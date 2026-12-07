use directcord_net::{NodeConfig, NodeEvent, P2pNode};
use directcord_protocol::{ChatScope, Identity};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::Duration;
use tokio::sync::broadcast::Receiver;
use tokio::time::timeout;

fn local_config(name: &str) -> NodeConfig {
    NodeConfig {
        bind_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)),
        discovery_port: 0,
        display_name: name.to_string(),
        enable_discovery: false,
    }
}

async fn wait_for_message(rx: &mut Receiver<NodeEvent>) -> Option<directcord_protocol::ChatMessage> {
    let deadline = Duration::from_secs(3);
    timeout(deadline, async {
        loop {
            match rx.recv().await {
                Ok(NodeEvent::MessageReceived(msg)) => return Some(msg),
                Ok(_) => continue,
                Err(_) => return None,
            }
        }
    })
    .await
    .ok()
    .flatten()
}

#[tokio::test]
async fn broadcast_group_and_direct_routing_between_three_nodes() {
    let alice = P2pNode::start(Identity::generate(), local_config("Alice"))
        .await
        .expect("start alice");
    let bob = P2pNode::start(Identity::generate(), local_config("Bob"))
        .await
        .expect("start bob");
    let charlie = P2pNode::start(Identity::generate(), local_config("Charlie"))
        .await
        .expect("start charlie");

    let mut bob_rx = bob.subscribe();
    let mut charlie_rx = charlie.subscribe();

    // Connect Alice <-> Bob and Alice <-> Charlie
    bob.connect_peer(alice.local_addr()).await.expect("bob->alice");
    charlie
        .connect_peer(alice.local_addr())
        .await
        .expect("charlie->alice");

    // Wait briefly for Hello handshakes to register peers
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(alice.list_peers().await.len(), 2);

    // 1. App-wide Broadcast from Alice -> reaches BOTH Bob and Charlie
    alice.send_broadcast("Hello everyone!").await.expect("broadcast");

    let bob_msg = wait_for_message(&mut bob_rx).await.expect("bob receives broadcast");
    let charlie_msg = wait_for_message(&mut charlie_rx)
        .await
        .expect("charlie receives broadcast");
    assert_eq!(bob_msg.content, "Hello everyone!");
    assert_eq!(bob_msg.scope, ChatScope::Broadcast);
    assert_eq!(charlie_msg.content, "Hello everyone!");

    // 2. 1-on-1 Direct Message from Alice -> Bob ONLY
    alice
        .send_direct(bob.peer_id(), "Secret DM for Bob")
        .await
        .expect("dm");

    let bob_dm = wait_for_message(&mut bob_rx).await.expect("bob receives dm");
    assert_eq!(bob_dm.content, "Secret DM for Bob");
    assert_eq!(
        bob_dm.scope,
        ChatScope::Direct {
            target: bob.peer_id()
        }
    );

    // Charlie must NOT receive Bob's DM
    let charlie_dm = timeout(Duration::from_millis(250), async {
        loop {
            if let Ok(NodeEvent::MessageReceived(m)) = charlie_rx.recv().await {
                return Some(m);
            }
        }
    })
    .await;
    assert!(charlie_dm.is_err(), "Charlie should not receive Bob's DM");

    // 3. Group Chat {Alice, Bob} -> reaches Bob ONLY, not Charlie
    let group = alice
        .create_group("CoreDev", vec![bob.peer_id()])
        .await
        .expect("create group");
    tokio::time::sleep(Duration::from_millis(100)).await;

    alice
        .send_group(&group.id, "Group message for CoreDev")
        .await
        .expect("group send");

    let bob_group_msg = wait_for_message(&mut bob_rx)
        .await
        .expect("bob receives group msg");
    assert_eq!(bob_group_msg.content, "Group message for CoreDev");
    assert_eq!(
        bob_group_msg.scope,
        ChatScope::Group {
            group_id: group.id.clone()
        }
    );

    let charlie_group = timeout(Duration::from_millis(250), async {
        loop {
            if let Ok(NodeEvent::MessageReceived(m)) = charlie_rx.recv().await {
                return Some(m);
            }
        }
    })
    .await;
    assert!(
        charlie_group.is_err(),
        "Charlie should not receive group msg for a group he is not in"
    );

    alice.shutdown();
    bob.shutdown();
    charlie.shutdown();
}

async fn wait_for<F, T>(rx: &mut Receiver<NodeEvent>, mut pick: F) -> Option<T>
where
    F: FnMut(NodeEvent) -> Option<T>,
{
    timeout(Duration::from_secs(3), async {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    if let Some(v) = pick(ev) {
                        return Some(v);
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => return None,
            }
        }
    })
    .await
    .ok()
    .flatten()
}

#[tokio::test]
async fn simultaneous_dials_collapse_to_one_connection() {
    let a = P2pNode::start(Identity::generate(), local_config("A")).await.unwrap();
    let b = P2pNode::start(Identity::generate(), local_config("B")).await.unwrap();

    let (ra, rb) = tokio::join!(a.connect_peer(b.local_addr()), b.connect_peer(a.local_addr()));
    // One of the two dials may be rejected as a duplicate; that's fine.
    let _ = (ra, rb);
    tokio::time::sleep(Duration::from_millis(500)).await;

    assert_eq!(a.list_peers().await.len(), 1);
    assert_eq!(b.list_peers().await.len(), 1);

    // The surviving connection must still carry traffic both ways.
    let mut b_rx = b.subscribe();
    a.send_broadcast("still alive").await.unwrap();
    let got = wait_for(&mut b_rx, |ev| match ev {
        NodeEvent::MessageReceived(m) => Some(m.content),
        _ => None,
    })
    .await;
    assert_eq!(got.as_deref(), Some("still alive"));

    a.shutdown();
    b.shutdown();
}

#[tokio::test]
async fn group_update_leave_and_message_edit_delete() {
    let alice = P2pNode::start(Identity::generate(), local_config("Alice")).await.unwrap();
    let bob = P2pNode::start(Identity::generate(), local_config("Bob")).await.unwrap();
    let carol = P2pNode::start(Identity::generate(), local_config("Carol")).await.unwrap();
    bob.connect_peer(alice.local_addr()).await.unwrap();
    carol.connect_peer(alice.local_addr()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;

    let mut bob_rx = bob.subscribe();
    let mut carol_rx = carol.subscribe();

    // Group {Alice, Bob}; then Alice adds Carol and removes Bob.
    let group = alice.create_group("Team", vec![bob.peer_id()]).await.unwrap();
    assert!(wait_for(&mut bob_rx, |ev| match ev {
        NodeEvent::GroupCreated(g) if g.id == group.id => Some(()),
        _ => None,
    })
    .await
    .is_some());

    alice
        .update_group(&group.id, Some("Team v2".into()), Some(vec![carol.peer_id()]))
        .await
        .unwrap();

    let removed = wait_for(&mut bob_rx, |ev| match ev {
        NodeEvent::GroupRemoved { group_id } => Some(group_id),
        _ => None,
    })
    .await;
    assert_eq!(removed.as_deref(), Some(group.id.as_str()));

    let carol_group = wait_for(&mut carol_rx, |ev| match ev {
        NodeEvent::GroupCreated(g) if g.id == group.id => Some(g),
        _ => None,
    })
    .await
    .expect("carol learns about the group");
    assert_eq!(carol_group.name, "Team v2");

    // Only the creator may edit the group.
    assert!(carol.update_group(&group.id, Some("hijack".into()), None).await.is_err());

    // Edit / delete are delivered to the scope with the author's identity.
    let msg = alice.send_group(&group.id, "draft").await.unwrap();
    assert!(wait_for(&mut carol_rx, |ev| match ev {
        NodeEvent::MessageReceived(m) if m.id == msg.id => Some(()),
        _ => None,
    })
    .await
    .is_some());

    alice
        .edit_message(msg.scope.clone(), msg.id, "final".into())
        .await
        .unwrap();
    let edited = wait_for(&mut carol_rx, |ev| match ev {
        NodeEvent::MessageEdited { peer_id, message_id, content, .. } if message_id == msg.id => {
            Some((peer_id, content))
        }
        _ => None,
    })
    .await
    .expect("edit delivered");
    assert_eq!(edited.0, alice.peer_id());
    assert_eq!(edited.1, "final");

    alice.delete_message(msg.scope.clone(), msg.id).await.unwrap();
    assert!(wait_for(&mut carol_rx, |ev| match ev {
        NodeEvent::MessageDeleted { message_id, .. } if message_id == msg.id => Some(()),
        _ => None,
    })
    .await
    .is_some());

    // Carol leaves: Alice's copy of the group drops her.
    let mut alice_rx = alice.subscribe();
    carol.leave_group(&group.id).await.unwrap();
    let updated = wait_for(&mut alice_rx, |ev| match ev {
        NodeEvent::GroupCreated(g) if g.id == group.id => Some(g),
        _ => None,
    })
    .await
    .expect("alice sees the leave");
    assert!(!updated.members.contains(&carol.peer_id()));

    alice.shutdown();
    bob.shutdown();
    carol.shutdown();
}
