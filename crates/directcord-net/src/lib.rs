mod tls;

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use directcord_protocol::{
    AttachmentMeta, ChatMessage, ChatScope, DiscoveryBeacon, GroupInfo, Identity, PacketPayload,
    PeerId, WirePacket, MAX_FRAME_SIZE,
};
use quinn::{Connection, Endpoint};
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::UdpSocket;
use tokio::sync::{broadcast, RwLock};
use tracing::{debug, info, warn};
use uuid::Uuid;

pub const DEFAULT_DISCOVERY_PORT: u16 = 45678;
pub const DEFAULT_QUIC_PORT: u16 = 45679;
const VOICE_DATAGRAM_MAGIC: &[u8; 4] = b"DCVA";

#[derive(Debug, Clone)]
pub struct NodeConfig {
    pub bind_addr: SocketAddr,
    pub discovery_port: u16,
    pub display_name: String,
    pub enable_discovery: bool,
}

impl NodeConfig {
    pub fn new(display_name: impl Into<String>, quic_port: u16) -> Self {
        Self {
            bind_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, quic_port)),
            discovery_port: DEFAULT_DISCOVERY_PORT,
            display_name: display_name.into(),
            enable_discovery: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PeerInfo {
    pub peer_id: PeerId,
    pub display_name: String,
    pub addr: SocketAddr,
    pub connected_at_ms: i64,
}

#[derive(Debug, Clone)]
pub enum NodeEvent {
    PeerConnected(PeerInfo),
    PeerDisconnected(PeerId),
    MessageReceived(ChatMessage),
    FileReceived {
        message: ChatMessage,
        data: Vec<u8>,
    },
    GroupCreated(GroupInfo),
    Typing {
        peer_id: PeerId,
        display_name: String,
        scope: ChatScope,
        is_typing: bool,
    },
    ReactionReceived {
        peer_id: PeerId,
        message_id: Uuid,
        emoji: String,
        added: bool,
    },
    VoiceStateChanged {
        peer_id: PeerId,
        display_name: String,
        channel_id: Option<String>,
    },
    VoiceAudioReceived {
        peer_id: PeerId,
        sample_rate: u32,
        pcm_i16_le: Vec<u8>,
    },
    Log(String),
}

struct PeerHandle {
    info: PeerInfo,
    conn: Connection,
}

struct NodeInner {
    identity: Identity,
    display_name: RwLock<String>,
    endpoint: Endpoint,
    local_addr: SocketAddr,
    peers: RwLock<HashMap<PeerId, PeerHandle>>,
    connecting: RwLock<HashSet<PeerId>>,
    groups: RwLock<HashMap<String, GroupInfo>>,
    local_voice_channel: RwLock<Option<String>>,
    peer_voice_channels: RwLock<HashMap<PeerId, String>>,
    events_tx: broadcast::Sender<NodeEvent>,
}

/// Core P2P QUIC node supporting Broadcast, Group, Direct (1-on-1), File Transfer, Reactions, and Voice.
#[derive(Clone)]
pub struct P2pNode {
    inner: Arc<NodeInner>,
}

impl P2pNode {
    pub async fn start(identity: Identity, config: NodeConfig) -> Result<Self> {
        let (server_config, client_config) = tls::build_quic_configs()?;
        let mut endpoint = Endpoint::server(server_config, config.bind_addr)
            .with_context(|| format!("failed to bind QUIC endpoint on {}", config.bind_addr))?;
        endpoint.set_default_client_config(client_config);

        let local_addr = endpoint.local_addr()?;
        let (events_tx, _) = broadcast::channel(1024);

        let inner = Arc::new(NodeInner {
            identity,
            display_name: RwLock::new(config.display_name),
            endpoint,
            local_addr,
            peers: RwLock::new(HashMap::new()),
            connecting: RwLock::new(HashSet::new()),
            groups: RwLock::new(HashMap::new()),
            local_voice_channel: RwLock::new(None),
            peer_voice_channels: RwLock::new(HashMap::new()),
            events_tx,
        });

        let node = Self { inner };
        node.emit_log(format!("QUICノード起動: {local_addr} (ID: {})", node.peer_id()));
        node.spawn_accept_loop();

        if config.enable_discovery {
            node.spawn_discovery_loop(config.discovery_port);
        }

        info!(
            peer_id = %node.peer_id(),
            addr = %local_addr,
            "P2P QUIC node started"
        );
        Ok(node)
    }

    fn emit_log(&self, msg: impl Into<String>) {
        let _ = self.inner.events_tx.send(NodeEvent::Log(msg.into()));
    }

    pub fn peer_id(&self) -> PeerId {
        self.inner.identity.peer_id()
    }

    pub async fn display_name(&self) -> String {
        self.inner.display_name.read().await.clone()
    }

    pub async fn set_display_name(&self, name: impl Into<String>) {
        let new_name = name.into();
        *self.inner.display_name.write().await = new_name.clone();
        if let Ok(hello) = self.inner.identity.sign_packet(PacketPayload::Hello {
            display_name: new_name,
            quic_port: self.inner.local_addr.port(),
        }) {
            let conns: Vec<Connection> = self
                .inner
                .peers
                .read()
                .await
                .values()
                .map(|h| h.conn.clone())
                .collect();
            for conn in conns {
                let _ = send_packet(&conn, &hello).await;
            }
        }
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.inner.local_addr
    }

    pub fn subscribe(&self) -> broadcast::Receiver<NodeEvent> {
        self.inner.events_tx.subscribe()
    }

    pub async fn seed_groups(&self, groups: Vec<GroupInfo>) {
        let mut map = self.inner.groups.write().await;
        for g in groups {
            map.insert(g.id.clone(), g);
        }
    }

    pub async fn list_peers(&self) -> Vec<PeerInfo> {
        self.inner
            .peers
            .read()
            .await
            .values()
            .map(|h| h.info.clone())
            .collect()
    }

    pub async fn list_groups(&self) -> Vec<GroupInfo> {
        self.inner.groups.read().await.values().cloned().collect()
    }

    pub async fn find_peer_by_prefix(&self, prefix: &str) -> Option<PeerInfo> {
        let prefix_lower = prefix.to_lowercase();
        self.inner
            .peers
            .read()
            .await
            .values()
            .find(|h| h.info.peer_id.to_hex().starts_with(&prefix_lower))
            .map(|h| h.info.clone())
    }

    pub async fn connect_peer(&self, addr: SocketAddr) -> Result<()> {
        self.emit_log(format!("QUIC接続試行: {addr}"));
        let connecting = self
            .inner
            .endpoint
            .connect(addr, "directcord.local")
            .with_context(|| format!("failed to initiate QUIC connection to {addr}"))?;
        let conn = connecting
            .await
            .with_context(|| format!("QUIC handshake failed with {addr}"))?;

        self.emit_log(format!("QUICハンドシェイク成功: {addr}"));
        self.handle_connection(conn).await?;
        Ok(())
    }

    async fn connections_for_scope(&self, scope: &ChatScope) -> Result<Vec<Connection>> {
        let peers = self.inner.peers.read().await;
        match scope {
            ChatScope::Broadcast => Ok(peers.values().map(|h| h.conn.clone()).collect()),
            ChatScope::Direct { target } => {
                let conn = peers
                    .get(target)
                    .map(|h| h.conn.clone())
                    .ok_or_else(|| anyhow!("peer {target} is not connected"))?;
                Ok(vec![conn])
            }
            ChatScope::Group { group_id } => {
                let members = self
                    .inner
                    .groups
                    .read()
                    .await
                    .get(group_id)
                    .map(|g| g.members.clone())
                    .ok_or_else(|| anyhow!("group '{group_id}' not found"))?;
                Ok(members
                    .iter()
                    .filter(|id| **id != self.peer_id())
                    .filter_map(|id| peers.get(id).map(|h| h.conn.clone()))
                    .collect())
            }
        }
    }

    pub async fn send_message(
        &self,
        scope: ChatScope,
        content: impl Into<String>,
        reply_to: Option<Uuid>,
    ) -> Result<ChatMessage> {
        let conns = self.connections_for_scope(&scope).await?;
        let display_name = self.display_name().await;
        let msg = ChatMessage::new(self.peer_id(), display_name, scope, content, reply_to);
        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::Chat(msg.clone()))?;

        for conn in conns {
            if let Err(e) = send_packet(&conn, &packet).await {
                warn!("failed to send message to {}: {e}", conn.remote_address());
            }
        }
        Ok(msg)
    }

    pub async fn send_broadcast(&self, content: impl Into<String>) -> Result<ChatMessage> {
        self.send_message(ChatScope::Broadcast, content, None).await
    }

    pub async fn send_direct(
        &self,
        target: PeerId,
        content: impl Into<String>,
    ) -> Result<ChatMessage> {
        self.send_message(ChatScope::Direct { target }, content, None)
            .await
    }

    pub async fn send_group(
        &self,
        group_id: &str,
        content: impl Into<String>,
    ) -> Result<ChatMessage> {
        self.send_message(
            ChatScope::Group {
                group_id: group_id.to_string(),
            },
            content,
            None,
        )
        .await
    }

    /// Send a file, image, or video attachment over a dedicated QUIC stream to the target scope.
    pub async fn send_file(
        &self,
        scope: ChatScope,
        file_name: String,
        mime_type: String,
        caption: String,
        data: Vec<u8>,
        reply_to: Option<Uuid>,
    ) -> Result<ChatMessage> {
        if data.len() > 50 * 1024 * 1024 {
            return Err(anyhow!("ファイルサイズ上限 (50MB) を超えています"));
        }
        let conns = self.connections_for_scope(&scope).await?;
        let display_name = self.display_name().await;
        let attachment = AttachmentMeta {
            file_id: Uuid::new_v4(),
            file_name,
            mime_type,
            size_bytes: data.len() as u64,
        };
        let msg = ChatMessage::new(self.peer_id(), display_name, scope, caption, reply_to)
            .with_attachment(attachment);

        let packet = self.inner.identity.sign_packet(PacketPayload::FileTransfer {
            message: msg.clone(),
            data,
        })?;

        for conn in conns {
            if let Err(e) = send_packet(&conn, &packet).await {
                warn!("failed to send file to {}: {e}", conn.remote_address());
            }
        }
        Ok(msg)
    }

    pub async fn send_reaction(
        &self,
        scope: ChatScope,
        message_id: Uuid,
        emoji: String,
        added: bool,
    ) -> Result<()> {
        let conns = self.connections_for_scope(&scope).await?;
        let packet = self.inner.identity.sign_packet(PacketPayload::Reaction {
            message_id,
            emoji,
            added,
        })?;
        for conn in conns {
            let _ = send_packet(&conn, &packet).await;
        }
        Ok(())
    }

    pub async fn create_group(
        &self,
        name: impl Into<String>,
        mut members: Vec<PeerId>,
    ) -> Result<GroupInfo> {
        if !members.contains(&self.peer_id()) {
            members.push(self.peer_id());
        }
        let group = GroupInfo {
            id: Uuid::new_v4().to_string()[..8].to_string(),
            name: name.into(),
            creator: self.peer_id(),
            members: members.clone(),
        };

        self.inner
            .groups
            .write()
            .await
            .insert(group.id.clone(), group.clone());

        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::GroupCreate(group.clone()))?;

        let peers = self.inner.peers.read().await;
        for member in &members {
            if *member == self.peer_id() {
                continue;
            }
            if let Some(handle) = peers.get(member) {
                let _ = send_packet(&handle.conn, &packet).await;
            }
        }

        let _ = self
            .inner
            .events_tx
            .send(NodeEvent::GroupCreated(group.clone()));
        Ok(group)
    }

    pub async fn send_typing(&self, scope: ChatScope, is_typing: bool) -> Result<()> {
        let packet = self.inner.identity.sign_packet(PacketPayload::Typing {
            scope: scope.clone(),
            is_typing,
        })?;

        let conns: Vec<Connection> = {
            let peers = self.inner.peers.read().await;
            match scope {
                ChatScope::Direct { target } => {
                    peers.get(&target).map(|h| h.conn.clone()).into_iter().collect()
                }
                _ => peers.values().map(|h| h.conn.clone()).collect(),
            }
        };

        for conn in conns {
            let _ = send_packet(&conn, &packet).await;
        }
        Ok(())
    }

    /// Join or leave a voice channel (or 1-on-1 call channel).
    pub async fn set_voice_channel(&self, channel_id: Option<String>) -> Result<()> {
        *self.inner.local_voice_channel.write().await = channel_id.clone();
        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::VoiceState { channel_id })?;
        let conns: Vec<Connection> = self
            .inner
            .peers
            .read()
            .await
            .values()
            .map(|h| h.conn.clone())
            .collect();
        for conn in conns {
            let _ = send_packet(&conn, &packet).await;
        }
        Ok(())
    }

    /// Broadcast a low-latency PCM audio frame over QUIC unreliable datagrams to peers in the same voice channel.
    pub async fn send_voice_audio(&self, sample_rate: u32, pcm_i16_le: &[u8]) {
        let Some(my_chan) = self.inner.local_voice_channel.read().await.clone() else {
            return;
        };

        let mut frame = Vec::with_capacity(4 + 32 + 4 + pcm_i16_le.len());
        frame.extend_from_slice(VOICE_DATAGRAM_MAGIC);
        frame.extend_from_slice(&self.peer_id().0);
        frame.extend_from_slice(&sample_rate.to_le_bytes());
        frame.extend_from_slice(pcm_i16_le);
        let bytes = bytes::Bytes::from(frame);

        let peer_chans = self.inner.peer_voice_channels.read().await;
        let peers = self.inner.peers.read().await;
        for (pid, ch) in peer_chans.iter() {
            if *ch == my_chan {
                if let Some(handle) = peers.get(pid) {
                    let _ = handle.conn.send_datagram(bytes.clone());
                }
            }
        }
    }

    pub fn shutdown(&self) {
        self.inner.endpoint.close(0u32.into(), b"shutdown");
    }

    fn spawn_accept_loop(&self) {
        let node = self.clone();
        tokio::spawn(async move {
            while let Some(incoming) = node.inner.endpoint.accept().await {
                let node_clone = node.clone();
                tokio::spawn(async move {
                    match incoming.await {
                        Ok(conn) => {
                            node_clone.emit_log(format!("QUIC着信接続: {}", conn.remote_address()));
                            if let Err(e) = node_clone.handle_connection(conn).await {
                                debug!("connection handler ended: {e}");
                            }
                        }
                        Err(e) => debug!("failed incoming QUIC handshake: {e}"),
                    }
                });
            }
        });
    }

    async fn handle_connection(&self, conn: Connection) -> Result<()> {
        let display_name = self.display_name().await;
        let hello = self.inner.identity.sign_packet(PacketPayload::Hello {
            display_name,
            quic_port: self.inner.local_addr.port(),
        })?;
        send_packet(&conn, &hello).await?;

        // Also announce current voice channel if already in a call
        if let Some(ch) = self.inner.local_voice_channel.read().await.clone() {
            if let Ok(vs) = self
                .inner
                .identity
                .sign_packet(PacketPayload::VoiceState {
                    channel_id: Some(ch),
                })
            {
                let _ = send_packet(&conn, &vs).await;
            }
        }

        // Spawn low-latency QUIC datagram reader for voice audio
        let dgram_conn = conn.clone();
        let dgram_node = self.clone();
        tokio::spawn(async move {
            while let Ok(data) = dgram_conn.read_datagram().await {
                if data.len() <= 40 || &data[0..4] != VOICE_DATAGRAM_MAGIC {
                    continue;
                }
                let mut pid_bytes = [0u8; 32];
                pid_bytes.copy_from_slice(&data[4..36]);
                let peer_id = PeerId(pid_bytes);
                if peer_id == dgram_node.peer_id() {
                    continue;
                }
                let sample_rate =
                    u32::from_le_bytes([data[36], data[37], data[38], data[39]]);
                let pcm_i16_le = data[40..].to_vec();
                let _ = dgram_node.inner.events_tx.send(NodeEvent::VoiceAudioReceived {
                    peer_id,
                    sample_rate,
                    pcm_i16_le,
                });
            }
        });

        let node = self.clone();
        tokio::spawn(async move {
            let mut remote_peer_id: Option<PeerId> = None;

            loop {
                match conn.accept_uni().await {
                    Ok(mut recv) => {
                        let buf = match recv.read_to_end(MAX_FRAME_SIZE + 4).await {
                            Ok(b) => b,
                            Err(e) => {
                                debug!("failed reading uni stream: {e}");
                                continue;
                            }
                        };

                        let packet = match WirePacket::decode_frame(&buf) {
                            Ok(p) => p,
                            Err(e) => {
                                warn!("rejected invalid/unsigned packet: {e}");
                                continue;
                            }
                        };

                        if packet.sender == node.peer_id() {
                            continue;
                        }

                        match packet.payload {
                            PacketPayload::Hello {
                                display_name,
                                quic_port: _,
                            } => {
                                let peer_id = packet.sender;
                                remote_peer_id = Some(peer_id);
                                let info = PeerInfo {
                                    peer_id,
                                    display_name: display_name.clone(),
                                    addr: conn.remote_address(),
                                    connected_at_ms: Utc::now().timestamp_millis(),
                                };
                                {
                                    let mut peers = node.inner.peers.write().await;
                                    peers.insert(
                                        peer_id,
                                        PeerHandle {
                                            info: info.clone(),
                                            conn: conn.clone(),
                                        },
                                    );
                                }
                                node.inner.connecting.write().await.remove(&peer_id);
                                node.emit_log(format!(
                                    "ピア接続確立: {} (#{}) @ {}",
                                    display_name,
                                    peer_id.short(),
                                    conn.remote_address()
                                ));
                                let _ = node
                                    .inner
                                    .events_tx
                                    .send(NodeEvent::PeerConnected(info));
                            }
                            PacketPayload::Chat(msg) => {
                                if msg.sender != packet.sender {
                                    continue;
                                }
                                let _ = node.inner.events_tx.send(NodeEvent::MessageReceived(msg));
                            }
                            PacketPayload::FileTransfer { message, data } => {
                                if message.sender != packet.sender {
                                    continue;
                                }
                                let _ = node
                                    .inner
                                    .events_tx
                                    .send(NodeEvent::FileReceived { message, data });
                            }
                            PacketPayload::GroupCreate(group) => {
                                node.inner
                                    .groups
                                    .write()
                                    .await
                                    .insert(group.id.clone(), group.clone());
                                let _ = node.inner.events_tx.send(NodeEvent::GroupCreated(group));
                            }
                            PacketPayload::Typing { scope, is_typing } => {
                                let display_name = node
                                    .inner
                                    .peers
                                    .read()
                                    .await
                                    .get(&packet.sender)
                                    .map(|h| h.info.display_name.clone())
                                    .unwrap_or_else(|| packet.sender.short());
                                let _ = node.inner.events_tx.send(NodeEvent::Typing {
                                    peer_id: packet.sender,
                                    display_name,
                                    scope,
                                    is_typing,
                                });
                            }
                            PacketPayload::Reaction {
                                message_id,
                                emoji,
                                added,
                            } => {
                                let _ = node.inner.events_tx.send(NodeEvent::ReactionReceived {
                                    peer_id: packet.sender,
                                    message_id,
                                    emoji,
                                    added,
                                });
                            }
                            PacketPayload::VoiceState { channel_id } => {
                                {
                                    let mut map = node.inner.peer_voice_channels.write().await;
                                    match &channel_id {
                                        Some(ch) => {
                                            map.insert(packet.sender, ch.clone());
                                        }
                                        None => {
                                            map.remove(&packet.sender);
                                        }
                                    }
                                }
                                let display_name = node
                                    .inner
                                    .peers
                                    .read()
                                    .await
                                    .get(&packet.sender)
                                    .map(|h| h.info.display_name.clone())
                                    .unwrap_or_else(|| packet.sender.short());
                                let _ = node.inner.events_tx.send(NodeEvent::VoiceStateChanged {
                                    peer_id: packet.sender,
                                    display_name,
                                    channel_id,
                                });
                            }
                            PacketPayload::Ping(nonce) => {
                                if let Ok(pong) =
                                    node.inner.identity.sign_packet(PacketPayload::Pong(nonce))
                                {
                                    let _ = send_packet(&conn, &pong).await;
                                }
                            }
                            PacketPayload::Pong(_)
                            | PacketPayload::GroupJoin { .. }
                            | PacketPayload::GroupLeave { .. } => {}
                        }
                    }
                    Err(e) => {
                        debug!("connection closed ({}): {e}", conn.remote_address());
                        break;
                    }
                }
            }

            if let Some(pid) = remote_peer_id {
                node.inner.peer_voice_channels.write().await.remove(&pid);
                let removed = node.inner.peers.write().await.remove(&pid).is_some();
                if removed {
                    node.emit_log(format!("ピア切断: #{}", pid.short()));
                    let _ = node.inner.events_tx.send(NodeEvent::PeerDisconnected(pid));
                }
            }
        });

        Ok(())
    }

    fn spawn_discovery_loop(&self, discovery_port: u16) {
        let node = self.clone();
        tokio::spawn(async move {
            let bind_addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, discovery_port));
            let socket = match bind_reusable_udp(bind_addr) {
                Ok(s) => {
                    node.emit_log(format!("UDP自動発見リスナー起動: 0.0.0.0:{discovery_port}"));
                    Arc::new(s)
                }
                Err(e) => {
                    node.emit_log(format!("UDP自動発見バインド失敗 ({bind_addr}): {e}"));
                    warn!("UDP discovery bind failed on {bind_addr}: {e}");
                    return;
                }
            };

            let tx_sock = socket.clone();
            let tx_node = node.clone();
            tokio::spawn(async move {
                let targets = [
                    SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::BROADCAST, discovery_port)),
                    SocketAddr::V4(SocketAddrV4::new(
                        Ipv4Addr::new(192, 168, 137, 255),
                        discovery_port,
                    )),
                ];
                let mut interval = tokio::time::interval(Duration::from_secs(2));
                loop {
                    interval.tick().await;
                    let display_name = tx_node.display_name().await;
                    let beacon = DiscoveryBeacon::new(
                        tx_node.peer_id(),
                        display_name,
                        tx_node.local_addr().port(),
                    );
                    if let Ok(bytes) = beacon.encode() {
                        for dst in targets {
                            let _ = tx_sock.send_to(&bytes, dst).await;
                        }
                    }
                }
            });

            let mut buf = [0u8; 1024];
            loop {
                let Ok((n, src)) = socket.recv_from(&mut buf).await else {
                    continue;
                };
                let Ok(beacon) = DiscoveryBeacon::decode(&buf[..n]) else {
                    continue;
                };
                if beacon.peer_id == node.peer_id() {
                    continue;
                }

                if node.inner.peers.read().await.contains_key(&beacon.peer_id) {
                    continue;
                }
                if !node.inner.connecting.write().await.insert(beacon.peer_id) {
                    continue;
                }

                let target = SocketAddr::new(src.ip(), beacon.quic_port);
                node.emit_log(format!(
                    "ビーコン検出: {} (#{}) @ {target} → 自動接続中",
                    beacon.display_name,
                    beacon.peer_id.short()
                ));

                let node_clone = node.clone();
                let pid = beacon.peer_id;
                tokio::spawn(async move {
                    if let Err(e) = node_clone.connect_peer(target).await {
                        node_clone.emit_log(format!("自動接続失敗 ({target}): {e}"));
                    }
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    node_clone.inner.connecting.write().await.remove(&pid);
                });
            }
        });
    }
}

fn bind_reusable_udp(addr: SocketAddr) -> Result<UdpSocket> {
    let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    sock.set_reuse_address(true)?;
    sock.set_broadcast(true)?;
    sock.set_nonblocking(true)?;
    sock.bind(&addr.into())?;
    let std_sock: std::net::UdpSocket = sock.into();
    Ok(UdpSocket::from_std(std_sock)?)
}

async fn send_packet(conn: &Connection, packet: &WirePacket) -> Result<()> {
    let frame = packet.encode_frame()?;
    let mut send = conn.open_uni().await?;
    send.write_all(&frame).await?;
    send.finish()?;
    Ok(())
}
