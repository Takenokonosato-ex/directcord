use anyhow::{Context, Result};
use directcord_protocol::{AttachmentMeta, ChatMessage, ChatScope, GroupInfo, Identity, PeerId};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

pub struct Storage {
    conn: Mutex<Connection>,
    attachments_dir: PathBuf,
}

impl Storage {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let db_path = path.as_ref();
        let parent = db_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(parent)?;
        let attachments_dir = parent.join("attachments");
        std::fs::create_dir_all(&attachments_dir)?;

        let conn = Connection::open(db_path).context("failed to open SQLite database")?;
        let storage = Self {
            conn: Mutex::new(conn),
            attachments_dir,
        };
        storage.init_schema()?;
        Ok(storage)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        let attachments_dir = std::env::temp_dir().join("directcord_test_attachments");
        let _ = std::fs::create_dir_all(&attachments_dir);
        let storage = Self {
            conn: Mutex::new(conn),
            attachments_dir,
        };
        storage.init_schema()?;
        Ok(storage)
    }

    fn init_schema(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS profile (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                secret_key_hex TEXT NOT NULL,
                display_name TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS groups (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                creator_hex TEXT NOT NULL,
                members_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                timestamp_ms INTEGER NOT NULL,
                sender_hex TEXT NOT NULL,
                sender_name TEXT NOT NULL,
                scope_kind TEXT NOT NULL,
                scope_key TEXT NOT NULL,
                content TEXT NOT NULL,
                reply_to TEXT,
                attachment_json TEXT
            );

            CREATE TABLE IF NOT EXISTS reactions (
                message_id TEXT NOT NULL,
                peer_hex TEXT NOT NULL,
                emoji TEXT NOT NULL,
                PRIMARY KEY (message_id, peer_hex, emoji)
            );

            CREATE INDEX IF NOT EXISTS idx_messages_scope_time
                ON messages (scope_kind, scope_key, timestamp_ms);
            ",
        )?;
        // Safe migration for existing Milestone 2 databases
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN attachment_json TEXT", []);
        Ok(())
    }

    pub fn load_or_create_profile(&self, default_name: &str) -> Result<(Identity, String)> {
        let conn = self.conn.lock().unwrap();
        let existing: Option<(String, String)> = conn
            .query_row(
                "SELECT secret_key_hex, display_name FROM profile WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;

        if let Some((hex_key, name)) = existing {
            let bytes = hex::decode(hex_key)?;
            if bytes.len() == 32 {
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&bytes);
                return Ok((Identity::from_secret_bytes(arr), name));
            }
        }

        let identity = Identity::generate();
        let hex_key = hex::encode(identity.secret_bytes());
        conn.execute(
            "INSERT OR REPLACE INTO profile (id, secret_key_hex, display_name) VALUES (1, ?1, ?2)",
            params![hex_key, default_name],
        )?;
        Ok((identity, default_name.to_string()))
    }

    pub fn update_display_name(&self, display_name: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE profile SET display_name = ?1 WHERE id = 1",
            params![display_name],
        )?;
        Ok(())
    }

    pub fn save_group(&self, group: &GroupInfo) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let member_hexes: Vec<String> = group.members.iter().map(|m| m.to_hex()).collect();
        let members_json = serde_json::to_string(&member_hexes)?;
        conn.execute(
            "INSERT OR REPLACE INTO groups (id, name, creator_hex, members_json) VALUES (?1, ?2, ?3, ?4)",
            params![group.id, group.name, group.creator.to_hex(), members_json],
        )?;
        Ok(())
    }

    pub fn list_groups(&self) -> Result<Vec<GroupInfo>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT id, name, creator_hex, members_json FROM groups ORDER BY name")?;
        let rows = stmt.query_map([], |row| {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let creator_hex: String = row.get(2)?;
            let members_json: String = row.get(3)?;
            Ok((id, name, creator_hex, members_json))
        })?;

        let mut out = Vec::new();
        for row in rows {
            let (id, name, creator_hex, members_json) = row?;
            let creator = PeerId::from_hex(&creator_hex)?;
            let member_hexes: Vec<String> = serde_json::from_str(&members_json)?;
            let mut members = Vec::new();
            for h in member_hexes {
                if let Ok(pid) = PeerId::from_hex(&h) {
                    members.push(pid);
                }
            }
            out.push(GroupInfo {
                id,
                name,
                creator,
                members,
            });
        }
        Ok(out)
    }

    pub fn save_attachment_bytes(&self, file_id: Uuid, data: &[u8]) -> Result<PathBuf> {
        let path = self.attachments_dir.join(format!("{file_id}.bin"));
        std::fs::write(&path, data)?;
        Ok(path)
    }

    pub fn load_attachment_bytes(&self, file_id: Uuid) -> Result<Vec<u8>> {
        let path = self.attachments_dir.join(format!("{file_id}.bin"));
        std::fs::read(&path).with_context(|| format!("attachment {file_id} not found on disk"))
    }

    pub fn save_message(&self, msg: &ChatMessage, local_peer: PeerId) -> Result<()> {
        let (scope_kind, scope_key) = scope_to_db(&msg.scope, msg.sender, local_peer);
        let attachment_json = msg
            .attachment
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO messages
                (id, timestamp_ms, sender_hex, sender_name, scope_kind, scope_key, content, reply_to, attachment_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                msg.id.to_string(),
                msg.timestamp_ms,
                msg.sender.to_hex(),
                msg.sender_name,
                scope_kind,
                scope_key,
                msg.content,
                msg.reply_to.map(|u| u.to_string()),
                attachment_json,
            ],
        )?;
        Ok(())
    }

    pub fn load_recent_messages(&self, limit: usize) -> Result<Vec<ChatMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, timestamp_ms, sender_hex, sender_name, scope_kind, scope_key, content, reply_to, attachment_json
             FROM messages
             ORDER BY timestamp_ms ASC
             LIMIT ?1",
        )?;

        let rows = stmt.query_map(params![limit as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
            ))
        })?;

        let mut messages = Vec::new();
        for row in rows {
            let (id_s, ts, sender_hex, sender_name, kind, key, content, reply_s, att_s) = row?;
            let Ok(id) = Uuid::parse_str(&id_s) else {
                continue;
            };
            let Ok(sender) = PeerId::from_hex(&sender_hex) else {
                continue;
            };
            let scope = match kind.as_str() {
                "broadcast" => ChatScope::Broadcast,
                "group" => ChatScope::Group { group_id: key },
                "direct" => match PeerId::from_hex(&key) {
                    Ok(other) => ChatScope::Direct { target: other },
                    Err(_) => continue,
                },
                _ => continue,
            };
            let reply_to = reply_s.and_then(|s| Uuid::parse_str(&s).ok());
            let attachment: Option<AttachmentMeta> =
                att_s.and_then(|s| serde_json::from_str(&s).ok());
            messages.push(ChatMessage {
                id,
                timestamp_ms: ts,
                sender,
                sender_name,
                scope,
                content,
                reply_to,
                attachment,
            });
        }
        Ok(messages)
    }

    pub fn save_reaction(&self, message_id: Uuid, peer: PeerId, emoji: &str, added: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        if added {
            conn.execute(
                "INSERT OR IGNORE INTO reactions (message_id, peer_hex, emoji) VALUES (?1, ?2, ?3)",
                params![message_id.to_string(), peer.to_hex(), emoji],
            )?;
        } else {
            conn.execute(
                "DELETE FROM reactions WHERE message_id = ?1 AND peer_hex = ?2 AND emoji = ?3",
                params![message_id.to_string(), peer.to_hex(), emoji],
            )?;
        }
        Ok(())
    }

    /// Map of message_id -> (emoji -> list of peer_hex)
    pub fn load_reactions(&self) -> Result<HashMap<String, HashMap<String, Vec<String>>>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT message_id, peer_hex, emoji FROM reactions")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        let mut map: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
        for row in rows {
            let (mid, peer_hex, emoji) = row?;
            map.entry(mid)
                .or_default()
                .entry(emoji)
                .or_default()
                .push(peer_hex);
        }
        Ok(map)
    }

    pub fn clear_history(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch("DELETE FROM messages; DELETE FROM reactions;")?;
        Ok(())
    }
}

fn scope_to_db(scope: &ChatScope, sender: PeerId, local_peer: PeerId) -> (&'static str, String) {
    match scope {
        ChatScope::Broadcast => ("broadcast", "global".to_string()),
        ChatScope::Group { group_id } => ("group", group_id.clone()),
        ChatScope::Direct { target } => {
            let other = if sender == local_peer { *target } else { sender };
            ("direct", other.to_hex())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_messages_attachments_and_reactions_persist() {
        let storage = Storage::open_in_memory().expect("open mem db");
        let (id1, name1) = storage.load_or_create_profile("Alice").expect("profile");
        assert_eq!(name1, "Alice");

        let att_id = Uuid::new_v4();
        storage
            .save_attachment_bytes(att_id, b"hello-binary")
            .expect("save att");
        assert_eq!(
            storage.load_attachment_bytes(att_id).expect("load att"),
            b"hello-binary"
        );

        let msg = ChatMessage::new(id1.peer_id(), "Alice", ChatScope::Broadcast, "Check this", None)
            .with_attachment(AttachmentMeta {
                file_id: att_id,
                file_name: "demo.png".into(),
                mime_type: "image/png".into(),
                size_bytes: 12,
            });
        storage.save_message(&msg, id1.peer_id()).expect("save msg");
        storage
            .save_reaction(msg.id, id1.peer_id(), "👍", true)
            .expect("save reaction");

        let loaded = storage.load_recent_messages(50).expect("load");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].attachment.as_ref().unwrap().file_name, "demo.png");

        let reactions = storage.load_reactions().expect("load reactions");
        assert_eq!(reactions[&msg.id.to_string()]["👍"].len(), 1);
    }
}
