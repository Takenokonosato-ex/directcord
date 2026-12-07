use anyhow::{Context, Result};
use directcord_protocol::{ChatMessage, ChatScope, GroupInfo, Identity, PeerId};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Mutex;
use uuid::Uuid;

pub struct Storage {
    conn: Mutex<Connection>,
}

impl Storage {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        if let Some(parent) = path.as_ref().parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(path).context("failed to open SQLite database")?;
        let storage = Self {
            conn: Mutex::new(conn),
        };
        storage.init_schema()?;
        Ok(storage)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        let storage = Self {
            conn: Mutex::new(conn),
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
                reply_to TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_messages_scope_time
                ON messages (scope_kind, scope_key, timestamp_ms);
            ",
        )?;
        Ok(())
    }

    /// Load existing local Ed25519 identity + display name, or generate and persist a new one.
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

    /// Save a chat message. For Direct messages, `local_peer` is used to normalize the conversation key.
    pub fn save_message(&self, msg: &ChatMessage, local_peer: PeerId) -> Result<()> {
        let (scope_kind, scope_key) = scope_to_db(&msg.scope, msg.sender, local_peer);
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO messages
                (id, timestamp_ms, sender_hex, sender_name, scope_kind, scope_key, content, reply_to)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                msg.id.to_string(),
                msg.timestamp_ms,
                msg.sender.to_hex(),
                msg.sender_name,
                scope_kind,
                scope_key,
                msg.content,
                msg.reply_to.map(|u| u.to_string()),
            ],
        )?;
        Ok(())
    }

    /// Load recent messages across all scopes (up to `limit` most recent).
    pub fn load_recent_messages(&self, limit: usize) -> Result<Vec<ChatMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, timestamp_ms, sender_hex, sender_name, scope_kind, scope_key, content, reply_to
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
            ))
        })?;

        let mut messages = Vec::new();
        for row in rows {
            let (id_s, ts, sender_hex, sender_name, kind, key, content, reply_s) = row?;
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
            messages.push(ChatMessage {
                id,
                timestamp_ms: ts,
                sender,
                sender_name,
                scope,
                content,
                reply_to,
            });
        }
        Ok(messages)
    }
}

fn scope_to_db(scope: &ChatScope, sender: PeerId, local_peer: PeerId) -> (&'static str, String) {
    match scope {
        ChatScope::Broadcast => ("broadcast", "global".to_string()),
        ChatScope::Group { group_id } => ("group", group_id.clone()),
        ChatScope::Direct { target } => {
            // Store the remote peer's ID as the DM conversation key so sent & received share one thread.
            let other = if sender == local_peer { *target } else { sender };
            ("direct", other.to_hex())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_and_messages_persist() {
        let storage = Storage::open_in_memory().expect("open mem db");
        let (id1, name1) = storage.load_or_create_profile("Alice").expect("profile");
        assert_eq!(name1, "Alice");

        let (id2, _) = storage.load_or_create_profile("Other").expect("reload");
        assert_eq!(id1.peer_id(), id2.peer_id());

        let bob = Identity::generate().peer_id();
        let msg1 = ChatMessage::new(id1.peer_id(), "Alice", ChatScope::Broadcast, "Hi all", None);
        let msg2 = ChatMessage::new(
            id1.peer_id(),
            "Alice",
            ChatScope::Direct { target: bob },
            "Hi Bob",
            None,
        );
        storage.save_message(&msg1, id1.peer_id()).expect("save 1");
        storage.save_message(&msg2, id1.peer_id()).expect("save 2");

        let loaded = storage.load_recent_messages(50).expect("load");
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].content, "Hi all");
        assert_eq!(loaded[1].content, "Hi Bob");
    }
}
