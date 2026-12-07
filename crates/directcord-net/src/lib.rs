mod tls;

use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use directcord_protocol::{
    sanitize_file_name, sanitize_name, AttachmentMeta, ChatMessage, ChatScope, DiscoveryBeacon,
    GroupInfo, Identity, PacketPayload, PeerId, WirePacket, MAX_ATTACHMENT_SIZE, MAX_FRAME_SIZE,
    MAX_MESSAGE_CHARS, PROTOCOL_VERSION,
};
use quinn::{Connection, Endpoint};
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::UdpSocket;
use tokio::sync::{broadcast, RwLock};
use tracing::{debug, info, warn};
use uuid::Uuid;

pub const DEFAULT_DISCOVERY_PORT: u16 = 45678;
pub const DEFAULT_QUIC_PORT: u16 = 45679;
const VOICE_DATAGRAM_MAGIC: &[u8; 4] = b"DCVA";
const VOICE_HEADER_LEN: usize = 4 + 32 + 4;
/// How many recently seen message ids are remembered for duplicate suppression.
const SEEN_CAPACITY: usize = 4096;
const MAX_EMOJI_CHARS: usize = 16;
const MAX_ID_CHARS: usize = 64;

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
    /// A group was created or updated (name / members). Treat as upsert.
    GroupCreated(GroupInfo),
    /// The local node is no longer a member of this group (left or removed).
    GroupRemoved {
        group_id: String,
    },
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
    /// A peer edited one of its messages. The receiver must verify that `peer_id` is the
    /// original author before applying it.
    MessageEdited {
        peer_id: PeerId,
        message_id: Uuid,
        content: String,
        edited_at_ms: i64,
    },
    /// A peer deleted one of its messages. Same ownership rule as `MessageEdited`.
    MessageDeleted {
        peer_id: PeerId,
        message_id: Uuid,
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

#[derive(Default)]
struct SeenIds {
    set: HashSet<Uuid>,
    order: VecDeque<Uuid>,
}

impl SeenIds {
    /// Returns `true` if the id had not been seen before.
    fn insert(&mut self, id: Uuid) -> bool {
        if !self.set.insert(id) {
            return false;
        }
        self.order.push_back(id);
        if self.order.len() > SEEN_CAPACITY {
            if let Some(old) = self.order.pop_front() {
                self.set.remove(&old);
            }
        }
        true
    }
}

struct NodeInner {
    identity: Identity,
    display_name: RwLock<String>,
    endpoint: Endpoint,
    local_addr: SocketAddr,
    cert_fingerprint: [u8; 32],
    peers: RwLock<HashMap<PeerId, PeerHandle>>,
    connecting: RwLock<HashSet<PeerId>>,
    groups: RwLock<HashMap<String, GroupInfo>>,
    local_voice_channel: RwLock<Option<String>>,
    peer_voice_channels: RwLock<HashMap<PeerId, String>>,
    seen_messages: Mutex<SeenIds>,
    events_tx: broadcast::Sender<NodeEvent>,
}

/// Core P2P QUIC node supporting Broadcast, Group, Direct (1-on-1), File Transfer, Reactions,
/// message edit / delete, and Voice.
#[derive(Clone)]
pub struct P2pNode {
    inner: Arc<NodeInner>,
}

impl P2pNode {
    pub async fn start(identity: Identity, config: NodeConfig) -> Result<Self> {
        let configs = tls::build_quic_configs()?;
        let mut endpoint = Endpoint::server(configs.server, config.bind_addr)
            .with_context(|| format!("failed to bind QUIC endpoint on {}", config.bind_addr))?;
        endpoint.set_default_client_config(configs.client);

        let local_addr = endpoint.local_addr()?;
        let (events_tx, _) = broadcast::channel(1024);

        let inner = Arc::new(NodeInner {
            display_name: RwLock::new(sanitize_name(&config.display_name, &identity.peer_id().short())),
            identity,
            endpoint,
            local_addr,
            cert_fingerprint: configs.cert_fingerprint,
            peers: RwLock::new(HashMap::new()),
            connecting: RwLock::new(HashSet::new()),
            groups: RwLock::new(HashMap::new()),
            local_voice_channel: RwLock::new(None),
            peer_voice_channels: RwLock::new(HashMap::new()),
            seen_messages: Mutex::new(SeenIds::default()),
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

    fn emit(&self, ev: NodeEvent) {
        let _ = self.inner.events_tx.send(ev);
    }

    fn emit_log(&self, msg: impl Into<String>) {
        self.emit(NodeEvent::Log(msg.into()));
    }

    pub fn peer_id(&self) -> PeerId {
        self.inner.identity.peer_id()
    }

    pub async fn display_name(&self) -> String {
        self.inner.display_name.read().await.clone()
    }

    fn hello_packet(&self, display_name: String) -> Result<WirePacket> {
        Ok(self.inner.identity.sign_packet(PacketPayload::Hello {
            display_name,
            quic_port: self.inner.local_addr.port(),
            protocol_version: PROTOCOL_VERSION,
            tls_fingerprint: self.inner.cert_fingerprint,
        })?)
    }

    /// Change the display name and re-announce it to every connected peer.
    /// Returns the sanitized name actually applied.
    pub async fn set_display_name(&self, name: impl Into<String>) -> String {
        let new_name = sanitize_name(&name.into(), &self.peer_id().short());
        *self.inner.display_name.write().await = new_name.clone();
        if let Ok(hello) = self.hello_packet(new_name.clone()) {
            for conn in self.all_connections().await {
                let _ = send_packet(&conn, &hello).await;
            }
        }
        new_name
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
        let conn = tokio::time::timeout(Duration::from_secs(8), connecting)
            .await
            .map_err(|_| anyhow!("QUIC handshake timed out ({addr})"))?
            .with_context(|| format!("QUIC handshake failed with {addr}"))?;

        self.emit_log(format!("QUICハンドシェイク成功: {addr}"));
        self.handle_connection(conn, true).await?;
        Ok(())
    }

    async fn all_connections(&self) -> Vec<Connection> {
        self.inner
            .peers
            .read()
            .await
            .values()
            .map(|h| h.conn.clone())
            .collect()
    }

    async fn connections_for_scope(&self, scope: &ChatScope) -> Result<Vec<Connection>> {
        match scope {
            ChatScope::Broadcast => Ok(self.all_connections().await),
            ChatScope::Direct { target } => {
                let peers = self.inner.peers.read().await;
                let conn = peers
                    .get(target)
                    .map(|h| h.conn.clone())
                    .ok_or_else(|| anyhow!("相手 ({}) はオフラインです", target.short()))?;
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
                    .ok_or_else(|| anyhow!("グループ '{group_id}' が見つかりません"))?;
                let me = self.peer_id();
                let peers = self.inner.peers.read().await;
                Ok(members
                    .iter()
                    .filter(|id| **id != me)
                    .filter_map(|id| peers.get(id).map(|h| h.conn.clone()))
                    .collect())
            }
        }
    }

    /// Whether `sender` is allowed to deliver a packet with this scope to us.
    async fn scope_allows(&self, scope: &ChatScope, sender: PeerId) -> bool {
        match scope {
            ChatScope::Broadcast => true,
            ChatScope::Direct { target } => *target == self.peer_id(),
            ChatScope::Group { group_id } => self
                .inner
                .groups
                .read()
                .await
                .get(group_id)
                .map(|g| g.members.contains(&sender) && g.members.contains(&self.peer_id()))
                .unwrap_or(false),
        }
    }

    fn mark_seen(&self, id: Uuid) -> bool {
        self.inner.seen_messages.lock().unwrap().insert(id)
    }

    async fn broadcast_packet(&self, conns: Vec<Connection>, packet: &WirePacket) {
        for conn in conns {
            if let Err(e) = send_packet(&conn, packet).await {
                warn!("failed to send packet to {}: {e}", conn.remote_address());
            }
        }
    }

    pub async fn send_message(
        &self,
        scope: ChatScope,
        content: impl Into<String>,
        reply_to: Option<Uuid>,
    ) -> Result<ChatMessage> {
        let content = content.into();
        if content.trim().is_empty() {
            bail!("空のメッセージは送信できません");
        }
        if content.chars().count() > MAX_MESSAGE_CHARS {
            bail!("メッセージが長すぎます (最大 {MAX_MESSAGE_CHARS} 文字)");
        }
        let conns = self.connections_for_scope(&scope).await?;
        let display_name = self.display_name().await;
        let msg = ChatMessage::new(self.peer_id(), display_name, scope, content, reply_to);
        self.mark_seen(msg.id);
        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::Chat(msg.clone()))?;
        self.broadcast_packet(conns, &packet).await;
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
        if data.len() > MAX_ATTACHMENT_SIZE {
            bail!("ファイルサイズ上限 (50MB) を超えています");
        }
        if caption.chars().count() > MAX_MESSAGE_CHARS {
            bail!("キャプションが長すぎます (最大 {MAX_MESSAGE_CHARS} 文字)");
        }
        let conns = self.connections_for_scope(&scope).await?;
        let display_name = self.display_name().await;
        let attachment = AttachmentMeta {
            file_id: Uuid::new_v4(),
            file_name: sanitize_file_name(&file_name),
            mime_type: sanitize_mime(&mime_type),
            size_bytes: data.len() as u64,
        };
        let msg = ChatMessage::new(self.peer_id(), display_name, scope, caption, reply_to)
            .with_attachment(attachment);
        self.mark_seen(msg.id);

        let packet = self.inner.identity.sign_packet(PacketPayload::FileTransfer {
            message: msg.clone(),
            data,
        })?;
        self.broadcast_packet(conns, &packet).await;
        Ok(msg)
    }

    pub async fn send_reaction(
        &self,
        scope: ChatScope,
        message_id: Uuid,
        emoji: String,
        added: bool,
    ) -> Result<()> {
        if emoji.is_empty() || emoji.chars().count() > MAX_EMOJI_CHARS {
            bail!("invalid emoji");
        }
        let conns = self.connections_for_scope(&scope).await?;
        let packet = self.inner.identity.sign_packet(PacketPayload::Reaction {
            message_id,
            emoji,
            added,
        })?;
        self.broadcast_packet(conns, &packet).await;
        Ok(())
    }

    /// Edit one of our own messages. The caller is responsible for checking ownership locally.
    pub async fn edit_message(
        &self,
        scope: ChatScope,
        message_id: Uuid,
        content: String,
    ) -> Result<i64> {
        if content.trim().is_empty() {
            bail!("空のメッセージにはできません（削除を使ってください）");
        }
        if content.chars().count() > MAX_MESSAGE_CHARS {
            bail!("メッセージが長すぎます (最大 {MAX_MESSAGE_CHARS} 文字)");
        }
        let edited_at_ms = Utc::now().timestamp_millis();
        // Offline peers simply miss the edit; that is not an error for the local user.
        let conns = self.connections_for_scope(&scope).await.unwrap_or_default();
        let packet = self.inner.identity.sign_packet(PacketPayload::MessageEdit {
            message_id,
            scope,
            content,
            edited_at_ms,
        })?;
        self.broadcast_packet(conns, &packet).await;
        Ok(edited_at_ms)
    }

    /// Delete (unsend) one of our own messages.
    pub async fn delete_message(&self, scope: ChatScope, message_id: Uuid) -> Result<()> {
        let conns = self.connections_for_scope(&scope).await.unwrap_or_default();
        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::MessageDelete { message_id, scope })?;
        self.broadcast_packet(conns, &packet).await;
        Ok(())
    }

    pub async fn create_group(
        &self,
        name: impl Into<String>,
        members: Vec<PeerId>,
    ) -> Result<GroupInfo> {
        let group = GroupInfo {
            id: Uuid::new_v4().simple().to_string()[..12].to_string(),
            name: sanitize_name(&name.into(), "グループ"),
            creator: self.peer_id(),
            members: normalize_members(members, self.peer_id()),
        };
        self.publish_group(group.clone(), &[]).await?;
        Ok(group)
    }

    /// Rename a group and/or replace its member list. Only the creator may do this.
    pub async fn update_group(
        &self,
        group_id: &str,
        name: Option<String>,
        members: Option<Vec<PeerId>>,
    ) -> Result<GroupInfo> {
        let existing = self
            .inner
            .groups
            .read()
            .await
            .get(group_id)
            .cloned()
            .ok_or_else(|| anyhow!("グループ '{group_id}' が見つかりません"))?;
        if existing.creator != self.peer_id() {
            bail!("グループを編集できるのは作成者のみです");
        }
        let mut updated = existing.clone();
        if let Some(n) = name {
            updated.name = sanitize_name(&n, &existing.name);
        }
        if let Some(m) = members {
            updated.members = normalize_members(m, self.peer_id());
        }
        // Removed members must also learn about the update so they drop the group.
        self.publish_group(updated.clone(), &existing.members).await?;
        Ok(updated)
    }

    async fn publish_group(&self, group: GroupInfo, previous_members: &[PeerId]) -> Result<()> {
        self.inner
            .groups
            .write()
            .await
            .insert(group.id.clone(), group.clone());

        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::GroupCreate(group.clone()))?;

        let me = self.peer_id();
        let targets: HashSet<PeerId> = group
            .members
            .iter()
            .chain(previous_members.iter())
            .copied()
            .filter(|p| *p != me)
            .collect();
        let conns: Vec<Connection> = {
            let peers = self.inner.peers.read().await;
            targets
                .iter()
                .filter_map(|p| peers.get(p).map(|h| h.conn.clone()))
                .collect()
        };
        self.broadcast_packet(conns, &packet).await;
        self.emit(NodeEvent::GroupCreated(group));
        Ok(())
    }

    /// Leave a group: notify the other members and forget it locally.
    pub async fn leave_group(&self, group_id: &str) -> Result<()> {
        let group = self
            .inner
            .groups
            .write()
            .await
            .remove(group_id)
            .ok_or_else(|| anyhow!("グループ '{group_id}' が見つかりません"))?;
        let packet = self.inner.identity.sign_packet(PacketPayload::GroupLeave {
            group_id: group_id.to_string(),
        })?;
        let me = self.peer_id();
        let conns: Vec<Connection> = {
            let peers = self.inner.peers.read().await;
            group
                .members
                .iter()
                .filter(|p| **p != me)
                .filter_map(|p| peers.get(p).map(|h| h.conn.clone()))
                .collect()
        };
        self.broadcast_packet(conns, &packet).await;
        self.emit(NodeEvent::GroupRemoved {
            group_id: group_id.to_string(),
        });
        Ok(())
    }

    pub async fn send_typing(&self, scope: ChatScope, is_typing: bool) -> Result<()> {
        let conns = self.connections_for_scope(&scope).await?;
        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::Typing { scope, is_typing })?;
        self.broadcast_packet(conns, &packet).await;
        Ok(())
    }

    /// Join or leave a voice channel (or 1-on-1 call channel).
    pub async fn set_voice_channel(&self, channel_id: Option<String>) -> Result<()> {
        if let Some(ch) = &channel_id {
            if ch.is_empty() || ch.chars().count() > MAX_ID_CHARS {
                bail!("invalid voice channel id");
            }
        }
        *self.inner.local_voice_channel.write().await = channel_id.clone();
        let packet = self
            .inner
            .identity
            .sign_packet(PacketPayload::VoiceState { channel_id })?;
        let conns = self.all_connections().await;
        self.broadcast_packet(conns, &packet).await;
        Ok(())
    }

    /// Send a low-latency PCM audio frame over QUIC unreliable datagrams to peers in the same
    /// voice channel.
    pub async fn send_voice_audio(&self, sample_rate: u32, pcm_i16_le: &[u8]) {
        let Some(my_chan) = self.inner.local_voice_channel.read().await.clone() else {
            return;
        };

        let mut frame = Vec::with_capacity(VOICE_HEADER_LEN + pcm_i16_le.len());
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
                            if let Err(e) = node_clone.handle_connection(conn, false).await {
                                debug!("connection handler ended: {e}");
                            }
                        }
                        Err(e) => debug!("failed incoming QUIC handshake: {e}"),
                    }
                });
            }
        });
    }

    /// Spawn a reader for unreliable voice datagrams. The speaking peer is taken from the
    /// authenticated connection, never from the datagram contents.
    fn spawn_voice_reader(&self, conn: Connection, peer_id: PeerId) {
        let node = self.clone();
        tokio::spawn(async move {
            while let Ok(data) = conn.read_datagram().await {
                if data.len() <= VOICE_HEADER_LEN || &data[0..4] != VOICE_DATAGRAM_MAGIC {
                    continue;
                }
                // Only play audio from peers that are in the same channel as us.
                let my_chan = node.inner.local_voice_channel.read().await.clone();
                let their_chan = node.inner.peer_voice_channels.read().await.get(&peer_id).cloned();
                if my_chan.is_none() || my_chan != their_chan {
                    continue;
                }
                let sample_rate = u32::from_le_bytes([data[36], data[37], data[38], data[39]]);
                if !(8_000..=96_000).contains(&sample_rate) {
                    continue;
                }
                node.emit(NodeEvent::VoiceAudioReceived {
                    peer_id,
                    sample_rate,
                    pcm_i16_le: data[VOICE_HEADER_LEN..].to_vec(),
                });
            }
        });
    }

    async fn handle_connection(&self, conn: Connection, initiated: bool) -> Result<()> {
        let hello = self.hello_packet(self.display_name().await)?;
        send_packet(&conn, &hello).await?;

        let node = self.clone();
        tokio::spawn(async move {
            let mut remote_peer_id: Option<PeerId> = None;

            loop {
                let mut recv = match conn.accept_uni().await {
                    Ok(r) => r,
                    Err(e) => {
                        debug!("connection closed ({}): {e}", conn.remote_address());
                        break;
                    }
                };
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

                // Every packet on this connection must come from the peer that authenticated
                // with Hello. Packets before Hello (other than Hello itself) are dropped.
                match (remote_peer_id, &packet.payload) {
                    (None, PacketPayload::Hello { .. }) => {}
                    (None, _) => continue,
                    (Some(pid), _) if pid != packet.sender => {
                        warn!("dropping packet with mismatched sender on authenticated connection");
                        continue;
                    }
                    _ => {}
                }

                let sender = packet.sender;
                match packet.payload {
                    PacketPayload::Hello {
                        display_name,
                        quic_port: _,
                        protocol_version,
                        tls_fingerprint,
                    } => {
                        if sender == node.peer_id() {
                            conn.close(0u32.into(), b"self-connection");
                            break;
                        }
                        if protocol_version != PROTOCOL_VERSION {
                            node.emit_log(format!(
                                "接続拒否: プロトコルバージョン不一致 (相手 v{protocol_version} / 自分 v{PROTOCOL_VERSION}) — 両方のPCで最新版を使ってください"
                            ));
                            conn.close(1u32.into(), b"protocol version mismatch");
                            break;
                        }
                        if tls::peer_cert_fingerprint(&conn) != Some(tls_fingerprint) {
                            node.emit_log(format!(
                                "接続拒否: TLS証明書とIDの不一致 (#{}) — なりすましの可能性",
                                sender.short()
                            ));
                            conn.close(2u32.into(), b"tls fingerprint mismatch");
                            break;
                        }

                        let display_name = sanitize_name(&display_name, &sender.short());
                        let first_hello = remote_peer_id.is_none();
                        if first_hello && !node.register_peer(&conn, sender, &display_name, initiated).await {
                            // A better connection to this peer already exists.
                            conn.close(0u32.into(), b"duplicate connection");
                            break;
                        }
                        if first_hello {
                            remote_peer_id = Some(sender);
                            node.spawn_voice_reader(conn.clone(), sender);
                            // Announce current voice channel now that the peer is known.
                            if let Some(ch) = node.inner.local_voice_channel.read().await.clone() {
                                if let Ok(vs) = node.inner.identity.sign_packet(
                                    PacketPayload::VoiceState { channel_id: Some(ch) },
                                ) {
                                    let _ = send_packet(&conn, &vs).await;
                                }
                            }
                        } else {
                            // Display-name change.
                            let info = {
                                let mut peers = node.inner.peers.write().await;
                                peers.get_mut(&sender).map(|h| {
                                    h.info.display_name = display_name.clone();
                                    h.info.clone()
                                })
                            };
                            if let Some(info) = info {
                                node.emit(NodeEvent::PeerConnected(info));
                            }
                        }
                    }
                    PacketPayload::Chat(msg) => {
                        if msg.sender != sender || msg.attachment.is_some() {
                            continue;
                        }
                        if let Some(msg) = node.accept_message(msg).await {
                            node.emit(NodeEvent::MessageReceived(msg));
                        }
                    }
                    PacketPayload::FileTransfer { message, data } => {
                        if message.sender != sender || data.len() > MAX_ATTACHMENT_SIZE {
                            continue;
                        }
                        let Some(mut message) = node.accept_message(message).await else {
                            continue;
                        };
                        let Some(att) = message.attachment.as_mut() else {
                            continue;
                        };
                        if att.size_bytes != data.len() as u64 {
                            warn!("attachment size mismatch; dropping");
                            continue;
                        }
                        att.file_name = sanitize_file_name(&att.file_name);
                        att.mime_type = sanitize_mime(&att.mime_type);
                        node.emit(NodeEvent::FileReceived { message, data });
                    }
                    PacketPayload::GroupCreate(group) => {
                        node.handle_group_create(sender, group).await;
                    }
                    PacketPayload::GroupLeave { group_id } => {
                        node.handle_group_leave(sender, &group_id).await;
                    }
                    PacketPayload::Typing { scope, is_typing } => {
                        if !node.scope_allows(&scope, sender).await {
                            continue;
                        }
                        let display_name = node.peer_name(sender).await;
                        node.emit(NodeEvent::Typing {
                            peer_id: sender,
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
                        if emoji.is_empty() || emoji.chars().count() > MAX_EMOJI_CHARS {
                            continue;
                        }
                        node.emit(NodeEvent::ReactionReceived {
                            peer_id: sender,
                            message_id,
                            emoji,
                            added,
                        });
                    }
                    PacketPayload::MessageEdit {
                        message_id,
                        scope,
                        content,
                        edited_at_ms,
                    } => {
                        if content.trim().is_empty()
                            || content.chars().count() > MAX_MESSAGE_CHARS
                            || !node.scope_allows(&scope, sender).await
                        {
                            continue;
                        }
                        node.emit(NodeEvent::MessageEdited {
                            peer_id: sender,
                            message_id,
                            content,
                            edited_at_ms,
                        });
                    }
                    PacketPayload::MessageDelete { message_id, scope } => {
                        if !node.scope_allows(&scope, sender).await {
                            continue;
                        }
                        node.emit(NodeEvent::MessageDeleted {
                            peer_id: sender,
                            message_id,
                        });
                    }
                    PacketPayload::VoiceState { channel_id } => {
                        let channel_id =
                            channel_id.filter(|c| !c.is_empty() && c.chars().count() <= MAX_ID_CHARS);
                        {
                            let mut map = node.inner.peer_voice_channels.write().await;
                            match &channel_id {
                                Some(ch) => {
                                    map.insert(sender, ch.clone());
                                }
                                None => {
                                    map.remove(&sender);
                                }
                            }
                        }
                        let display_name = node.peer_name(sender).await;
                        node.emit(NodeEvent::VoiceStateChanged {
                            peer_id: sender,
                            display_name,
                            channel_id,
                        });
                    }
                    PacketPayload::Ping(nonce) => {
                        if let Ok(pong) = node.inner.identity.sign_packet(PacketPayload::Pong(nonce)) {
                            let _ = send_packet(&conn, &pong).await;
                        }
                    }
                    PacketPayload::Pong(_) | PacketPayload::GroupJoin { .. } => {}
                }
            }

            if let Some(pid) = remote_peer_id {
                node.unregister_peer(pid, &conn).await;
            }
        });

        Ok(())
    }

    /// Register an authenticated connection for `peer_id`. When two connections to the same
    /// peer exist (both sides dialled simultaneously), both nodes deterministically keep the one
    /// initiated by the peer with the lower id. Returns `false` if this connection should be
    /// closed in favour of an existing one.
    async fn register_peer(
        &self,
        conn: &Connection,
        peer_id: PeerId,
        display_name: &str,
        initiated: bool,
    ) -> bool {
        let info = PeerInfo {
            peer_id,
            display_name: display_name.to_string(),
            addr: conn.remote_address(),
            connected_at_ms: Utc::now().timestamp_millis(),
        };
        {
            let mut peers = self.inner.peers.write().await;
            if let Some(existing) = peers.get(&peer_id) {
                let existing_alive = existing.conn.close_reason().is_none();
                if existing_alive && existing.conn.stable_id() != conn.stable_id() {
                    let preferred_initiated = self.peer_id() < peer_id;
                    if initiated != preferred_initiated {
                        return false;
                    }
                    existing.conn.close(0u32.into(), b"duplicate connection");
                }
            }
            peers.insert(
                peer_id,
                PeerHandle {
                    info: info.clone(),
                    conn: conn.clone(),
                },
            );
        }
        self.inner.connecting.write().await.remove(&peer_id);
        self.emit_log(format!(
            "ピア接続確立: {} (#{}) @ {}",
            info.display_name,
            peer_id.short(),
            info.addr
        ));
        self.emit(NodeEvent::PeerConnected(info));
        true
    }

    /// Remove a peer only if `conn` is still the registered connection for it, so that closing a
    /// superseded duplicate connection never drops a live peer.
    async fn unregister_peer(&self, pid: PeerId, conn: &Connection) {
        let removed = {
            let mut peers = self.inner.peers.write().await;
            match peers.get(&pid) {
                Some(h) if h.conn.stable_id() == conn.stable_id() => {
                    peers.remove(&pid);
                    true
                }
                _ => false,
            }
        };
        if removed {
            self.inner.peer_voice_channels.write().await.remove(&pid);
            self.emit_log(format!("ピア切断: #{}", pid.short()));
            self.emit(NodeEvent::PeerDisconnected(pid));
        }
    }

    async fn peer_name(&self, pid: PeerId) -> String {
        self.inner
            .peers
            .read()
            .await
            .get(&pid)
            .map(|h| h.info.display_name.clone())
            .unwrap_or_else(|| pid.short())
    }

    /// Validate an incoming chat / file message: scope permission, size, duplicates.
    async fn accept_message(&self, mut msg: ChatMessage) -> Option<ChatMessage> {
        if msg.content.chars().count() > MAX_MESSAGE_CHARS {
            return None;
        }
        if !self.scope_allows(&msg.scope, msg.sender).await {
            debug!("dropping message outside permitted scope from {}", msg.sender);
            return None;
        }
        if !self.mark_seen(msg.id) {
            return None;
        }
        msg.sender_name = sanitize_name(&msg.sender_name, &msg.sender.short());
        Some(msg)
    }

    async fn handle_group_create(&self, sender: PeerId, mut group: GroupInfo) {
        if group.creator != sender
            || group.id.is_empty()
            || group.id.chars().count() > MAX_ID_CHARS
        {
            return;
        }
        let me = self.peer_id();
        group.name = sanitize_name(&group.name, "グループ");
        group.members = normalize_members(group.members, sender);

        let mut groups = self.inner.groups.write().await;
        let existing = groups.get(&group.id).cloned();
        if let Some(existing) = &existing {
            if existing.creator != sender {
                // Group ids are not allowed to be hijacked by another peer.
                return;
            }
        }
        if group.members.contains(&me) {
            groups.insert(group.id.clone(), group.clone());
            drop(groups);
            self.emit(NodeEvent::GroupCreated(group));
        } else if existing.is_some() {
            groups.remove(&group.id);
            drop(groups);
            self.emit_log(format!("グループ「{}」から外されました", group.name));
            self.emit(NodeEvent::GroupRemoved { group_id: group.id });
        }
    }

    async fn handle_group_leave(&self, sender: PeerId, group_id: &str) {
        let updated = {
            let mut groups = self.inner.groups.write().await;
            let Some(group) = groups.get_mut(group_id) else {
                return;
            };
            if !group.members.contains(&sender) {
                return;
            }
            group.members.retain(|m| *m != sender);
            group.clone()
        };
        self.emit(NodeEvent::GroupCreated(updated));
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
                let (n, src) = match socket.recv_from(&mut buf).await {
                    Ok(v) => v,
                    Err(_) => {
                        // Avoid a hot loop if the socket keeps erroring (e.g. ICMP unreachable).
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        continue;
                    }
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
                    sanitize_name(&beacon.display_name, &beacon.peer_id.short()),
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

/// Deduplicate members and ensure `must_include` is present.
fn normalize_members(members: Vec<PeerId>, must_include: PeerId) -> Vec<PeerId> {
    let mut seen = HashSet::new();
    let mut out: Vec<PeerId> = members.into_iter().filter(|m| seen.insert(*m)).collect();
    if !out.contains(&must_include) {
        out.push(must_include);
    }
    out
}

fn sanitize_mime(mime: &str) -> String {
    let ok = !mime.is_empty()
        && mime.len() <= 100
        && mime
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '+' | '.' | '_'));
    if ok {
        mime.to_ascii_lowercase()
    } else {
        "application/octet-stream".to_string()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seen_ids_dedupe_and_evict() {
        let mut seen = SeenIds::default();
        let first = Uuid::new_v4();
        assert!(seen.insert(first));
        assert!(!seen.insert(first));
        for _ in 0..SEEN_CAPACITY {
            seen.insert(Uuid::new_v4());
        }
        // The oldest id was evicted and is accepted again.
        assert!(seen.insert(first));
    }

    #[test]
    fn mime_and_members_are_normalized() {
        assert_eq!(sanitize_mime("image/PNG"), "image/png");
        assert_eq!(sanitize_mime("text/html; charset=x"), "application/octet-stream");
        let a = Identity::generate().peer_id();
        let b = Identity::generate().peer_id();
        let m = normalize_members(vec![b, b], a);
        assert_eq!(m.len(), 2);
        assert!(m.contains(&a));
    }
}
