use chrono::Utc;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use std::fmt;
use thiserror::Error;
use uuid::Uuid;

/// Maximum wire frame size: 64 MiB (supports images, short videos, and file transfers).
pub const MAX_FRAME_SIZE: usize = 64 * 1024 * 1024;
/// Maximum attachment payload size accepted from the network (50 MiB).
pub const MAX_ATTACHMENT_SIZE: usize = 50 * 1024 * 1024;
/// Maximum length (in chars) of a chat message body.
pub const MAX_MESSAGE_CHARS: usize = 8_000;
/// Maximum length (in chars) of display names / group names.
pub const MAX_NAME_CHARS: usize = 64;
/// Wire protocol version. Bumped whenever `PacketPayload` changes incompatibly.
pub const PROTOCOL_VERSION: u16 = 2;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("serialization failed: {0}")]
    Serialization(#[from] postcard::Error),
    #[error("invalid signature")]
    InvalidSignature,
    #[error("invalid public key bytes")]
    InvalidPublicKey,
    #[error("frame too large: {0} bytes (max {MAX_FRAME_SIZE})")]
    FrameTooLarge(usize),
    #[error("incomplete frame header")]
    IncompleteHeader,
    #[error("incomplete frame body: expected {expected} bytes, got {actual}")]
    IncompleteBody { expected: usize, actual: usize },
}

/// Persistent peer identifier backed by a 32-byte Ed25519 verifying key.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct PeerId(pub [u8; 32]);

impl PeerId {
    pub fn to_hex(&self) -> String {
        hex::encode(self.0)
    }

    /// Short 8-character human-readable prefix.
    pub fn short(&self) -> String {
        hex::encode(&self.0[..4])
    }

    pub fn from_hex(s: &str) -> Result<Self, ProtocolError> {
        let bytes = hex::decode(s).map_err(|_| ProtocolError::InvalidPublicKey)?;
        if bytes.len() != 32 {
            return Err(ProtocolError::InvalidPublicKey);
        }
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&bytes);
        Ok(Self(arr))
    }

    pub fn verifying_key(&self) -> Result<VerifyingKey, ProtocolError> {
        VerifyingKey::from_bytes(&self.0).map_err(|_| ProtocolError::InvalidPublicKey)
    }
}

impl fmt::Debug for PeerId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "PeerId({})", self.short())
    }
}

impl fmt::Display for PeerId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.short())
    }
}

/// Local node cryptographic identity.
#[derive(Clone)]
pub struct Identity {
    signing_key: SigningKey,
}

impl Identity {
    pub fn generate() -> Self {
        let signing_key = SigningKey::generate(&mut OsRng);
        Self { signing_key }
    }

    pub fn from_secret_bytes(bytes: [u8; 32]) -> Self {
        Self {
            signing_key: SigningKey::from_bytes(&bytes),
        }
    }

    pub fn secret_bytes(&self) -> [u8; 32] {
        self.signing_key.to_bytes()
    }

    pub fn peer_id(&self) -> PeerId {
        PeerId(self.signing_key.verifying_key().to_bytes())
    }

    pub fn sign_packet(&self, payload: PacketPayload) -> Result<WirePacket, ProtocolError> {
        let payload_bytes = postcard::to_allocvec(&payload)?;
        let signature = self.signing_key.sign(&payload_bytes);
        Ok(WirePacket {
            sender: self.peer_id(),
            signature: signature.to_bytes().to_vec(),
            payload,
        })
    }
}

/// Target scope of a chat message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChatScope {
    /// App-wide broadcast to everyone in the room (#general).
    Broadcast,
    /// Group chat / channel message.
    Group { group_id: String },
    /// 1-on-1 Direct Message.
    Direct { target: PeerId },
}

/// Metadata describing a group chat / channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupInfo {
    pub id: String,
    pub name: String,
    pub creator: PeerId,
    pub members: Vec<PeerId>,
}

/// Metadata describing a file, image, or video attachment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentMeta {
    pub file_id: Uuid,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
}

/// A chat message sent across any scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: Uuid,
    pub timestamp_ms: i64,
    pub sender: PeerId,
    pub sender_name: String,
    pub scope: ChatScope,
    pub content: String,
    pub reply_to: Option<Uuid>,
    pub attachment: Option<AttachmentMeta>,
}

impl ChatMessage {
    pub fn new(
        sender: PeerId,
        sender_name: impl Into<String>,
        scope: ChatScope,
        content: impl Into<String>,
        reply_to: Option<Uuid>,
    ) -> Self {
        Self {
            id: Uuid::new_v4(),
            timestamp_ms: Utc::now().timestamp_millis(),
            sender,
            sender_name: sender_name.into(),
            scope,
            content: content.into(),
            reply_to,
            attachment: None,
        }
    }

    pub fn with_attachment(mut self, attachment: AttachmentMeta) -> Self {
        self.attachment = Some(attachment);
        self
    }
}

/// Wire payload variants.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PacketPayload {
    /// Handshake. `tls_fingerprint` is the SHA-256 of the sender's own TLS certificate.
    /// Because the packet is Ed25519-signed, it binds the QUIC/TLS session to the sender's
    /// PeerId and defeats man-in-the-middle relays that terminate TLS with their own cert.
    Hello {
        display_name: String,
        quic_port: u16,
        protocol_version: u16,
        tls_fingerprint: [u8; 32],
    },
    Chat(ChatMessage),
    FileTransfer {
        message: ChatMessage,
        data: Vec<u8>,
    },
    /// Create a group, or (when re-sent by its creator) update its name / member list.
    GroupCreate(GroupInfo),
    GroupJoin {
        group_id: String,
    },
    GroupLeave {
        group_id: String,
    },
    Typing {
        scope: ChatScope,
        is_typing: bool,
    },
    Reaction {
        message_id: Uuid,
        emoji: String,
        added: bool,
    },
    VoiceState {
        channel_id: Option<String>,
    },
    Ping(u64),
    Pong(u64),
    /// Edit the content of one of the sender's own messages.
    MessageEdit {
        message_id: Uuid,
        scope: ChatScope,
        content: String,
        edited_at_ms: i64,
    },
    /// Delete (unsend) one of the sender's own messages.
    MessageDelete {
        message_id: Uuid,
        scope: ChatScope,
    },
}

/// Signed envelope transmitted over QUIC streams.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WirePacket {
    pub sender: PeerId,
    pub signature: Vec<u8>,
    pub payload: PacketPayload,
}

impl WirePacket {
    pub fn verify(&self) -> Result<(), ProtocolError> {
        let sig_bytes: [u8; 64] = self
            .signature
            .as_slice()
            .try_into()
            .map_err(|_| ProtocolError::InvalidSignature)?;
        let signature = Signature::from_bytes(&sig_bytes);
        let verifying_key = self.sender.verifying_key()?;
        let payload_bytes = postcard::to_allocvec(&self.payload)?;
        verifying_key
            .verify(&payload_bytes, &signature)
            .map_err(|_| ProtocolError::InvalidSignature)
    }

    /// Encode with a 4-byte big-endian length prefix.
    pub fn encode_frame(&self) -> Result<Vec<u8>, ProtocolError> {
        let body = postcard::to_allocvec(self)?;
        if body.len() > MAX_FRAME_SIZE {
            return Err(ProtocolError::FrameTooLarge(body.len()));
        }
        let len = body.len() as u32;
        let mut frame = Vec::with_capacity(4 + body.len());
        frame.extend_from_slice(&len.to_be_bytes());
        frame.extend_from_slice(&body);
        Ok(frame)
    }

    /// Decode a length-prefixed frame and verify its Ed25519 signature.
    pub fn decode_frame(frame: &[u8]) -> Result<Self, ProtocolError> {
        if frame.len() < 4 {
            return Err(ProtocolError::IncompleteHeader);
        }
        let len = u32::from_be_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
        if len > MAX_FRAME_SIZE {
            return Err(ProtocolError::FrameTooLarge(len));
        }
        let body = &frame[4..];
        if body.len() < len {
            return Err(ProtocolError::IncompleteBody {
                expected: len,
                actual: body.len(),
            });
        }
        let packet: WirePacket = postcard::from_bytes(&body[..len])?;
        packet.verify()?;
        Ok(packet)
    }
}

/// Trim, strip control characters and clamp a user-supplied name.
pub fn sanitize_name(input: &str, fallback: &str) -> String {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_NAME_CHARS)
        .collect();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

/// Strip any path components and characters that are invalid in Windows file names.
pub fn sanitize_file_name(input: &str) -> String {
    let base = input.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(180)
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        "file".to_string()
    } else {
        cleaned
    }
}

/// Lightweight UDP beacon broadcast on the Wi-Fi Direct subnet for zero-config peer discovery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveryBeacon {
    pub magic: [u8; 4],
    pub peer_id: PeerId,
    pub display_name: String,
    pub quic_port: u16,
}

impl DiscoveryBeacon {
    pub const MAGIC: [u8; 4] = *b"DCRD";

    pub fn new(peer_id: PeerId, display_name: impl Into<String>, quic_port: u16) -> Self {
        Self {
            magic: Self::MAGIC,
            peer_id,
            display_name: display_name.into(),
            quic_port,
        }
    }

    pub fn encode(&self) -> Result<Vec<u8>, ProtocolError> {
        Ok(postcard::to_allocvec(self)?)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, ProtocolError> {
        let beacon: Self = postcard::from_bytes(bytes)?;
        if beacon.magic != Self::MAGIC {
            return Err(ProtocolError::InvalidSignature);
        }
        Ok(beacon)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_verify_and_frame_roundtrip() {
        let alice = Identity::generate();
        let bob = Identity::generate();

        let msg = ChatMessage::new(
            alice.peer_id(),
            "Alice",
            ChatScope::Direct {
                target: bob.peer_id(),
            },
            "Hello Bob over Wi-Fi Direct!",
            None,
        );

        let packet = alice
            .sign_packet(PacketPayload::Chat(msg.clone()))
            .expect("sign");
        assert!(packet.verify().is_ok());

        let frame = packet.encode_frame().expect("encode");
        let decoded = WirePacket::decode_frame(&frame).expect("decode");
        assert_eq!(decoded.sender, alice.peer_id());
        assert_eq!(decoded.payload, PacketPayload::Chat(msg));
    }

    #[test]
    fn tampered_packet_is_rejected() {
        let alice = Identity::generate();
        let msg = ChatMessage::new(
            alice.peer_id(),
            "Alice",
            ChatScope::Broadcast,
            "Original text",
            None,
        );

        let mut packet = alice.sign_packet(PacketPayload::Chat(msg)).expect("sign");
        if let PacketPayload::Chat(ref mut m) = packet.payload {
            m.content = "Tampered text".to_string();
        }
        assert!(matches!(
            packet.verify(),
            Err(ProtocolError::InvalidSignature)
        ));
    }

    #[test]
    fn sanitizers_strip_paths_and_control_chars() {
        assert_eq!(sanitize_file_name("..\\..\\Windows\\evil.exe"), "evil.exe");
        assert_eq!(sanitize_file_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_file_name("a<b>c.txt"), "abc.txt");
        assert_eq!(sanitize_file_name(""), "file");
        assert_eq!(sanitize_name("  Bob\u{7}  ", "x"), "Bob");
        assert_eq!(sanitize_name("   ", "fallback"), "fallback");
        assert_eq!(
            sanitize_name(&"a".repeat(200), "x").chars().count(),
            MAX_NAME_CHARS
        );
    }

    #[test]
    fn hello_roundtrip_carries_fingerprint() {
        let alice = Identity::generate();
        let packet = alice
            .sign_packet(PacketPayload::Hello {
                display_name: "Alice".into(),
                quic_port: 45679,
                protocol_version: PROTOCOL_VERSION,
                tls_fingerprint: [7u8; 32],
            })
            .expect("sign");
        let decoded = WirePacket::decode_frame(&packet.encode_frame().unwrap()).unwrap();
        assert_eq!(decoded.payload, packet.payload);
    }

    #[test]
    fn discovery_beacon_roundtrip() {
        let alice = Identity::generate();
        let beacon = DiscoveryBeacon::new(alice.peer_id(), "Alice", 45679);
        let bytes = beacon.encode().expect("encode");
        let decoded = DiscoveryBeacon::decode(&bytes).expect("decode");
        assert_eq!(decoded, beacon);
    }
}
