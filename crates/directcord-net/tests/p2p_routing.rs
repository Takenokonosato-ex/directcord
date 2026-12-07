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
