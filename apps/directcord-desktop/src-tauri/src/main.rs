#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use directcord_net::{
    NodeConfig, NodeEvent, P2pNode, PeerInfo, DEFAULT_DISCOVERY_PORT, DEFAULT_QUIC_PORT,
};
use directcord_protocol::{
    sanitize_file_name, AttachmentMeta, ChatMessage, ChatScope, GroupInfo, PeerId,
    MAX_ATTACHMENT_SIZE,
};
use directcord_storage::{Storage, StoredMessage};
use directcord_wifidirect::DiscoveredRoom;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_notification::NotificationExt;
use uuid::Uuid;
use wifi::WifiManager;

mod clipboard;
mod wifi;

#[derive(Debug, Clone, Serialize)]
struct PeerDto {
    peer_id: String,
    short_id: String,
    display_name: String,
    addr: String,
}

impl From<PeerInfo> for PeerDto {
    fn from(p: PeerInfo) -> Self {
        Self {
            peer_id: p.peer_id.to_hex(),
            short_id: p.peer_id.short(),
            display_name: p.display_name,
            addr: p.addr.to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct GroupDto {
    id: String,
    name: String,
    creator_id: String,
    members: Vec<String>,
}

impl From<GroupInfo> for GroupDto {
    fn from(g: GroupInfo) -> Self {
        Self {
            id: g.id,
            name: g.name,
            creator_id: g.creator.to_hex(),
            members: g.members.into_iter().map(|m| m.to_hex()).collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ScopeDto {
    Broadcast,
    Group { group_id: String },
    Direct { peer_id: String },
}

impl ScopeDto {
    fn to_proto(&self) -> Result<ChatScope, String> {
        match self {
            ScopeDto::Broadcast => Ok(ChatScope::Broadcast),
            ScopeDto::Group { group_id } => Ok(ChatScope::Group {
                group_id: group_id.clone(),
            }),
            ScopeDto::Direct { peer_id } => Ok(ChatScope::Direct {
                target: PeerId::from_hex(peer_id).map_err(|e| e.to_string())?,
            }),
        }
    }
}

impl From<ChatScope> for ScopeDto {
    fn from(s: ChatScope) -> Self {
        match s {
            ChatScope::Broadcast => ScopeDto::Broadcast,
            ChatScope::Group { group_id } => ScopeDto::Group { group_id },
            ChatScope::Direct { target } => ScopeDto::Direct {
                peer_id: target.to_hex(),
            },
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct AttachmentDto {
    file_id: String,
    file_name: String,
    mime_type: String,
    size_bytes: u64,
}

impl From<AttachmentMeta> for AttachmentDto {
    fn from(a: AttachmentMeta) -> Self {
        Self {
            file_id: a.file_id.to_string(),
            file_name: a.file_name,
            mime_type: a.mime_type,
            size_bytes: a.size_bytes,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct MessageDto {
    id: String,
    timestamp_ms: i64,
    sender_id: String,
    sender_short: String,
    sender_name: String,
    scope: ScopeDto,
    content: String,
    reply_to: Option<String>,
    attachment: Option<AttachmentDto>,
    edited_at_ms: Option<i64>,
}

impl From<ChatMessage> for MessageDto {
    fn from(m: ChatMessage) -> Self {
        Self {
            id: m.id.to_string(),
            timestamp_ms: m.timestamp_ms,
            sender_id: m.sender.to_hex(),
            sender_short: m.sender.short(),
            sender_name: m.sender_name,
            scope: m.scope.into(),
            content: m.content,
            reply_to: m.reply_to.map(|u| u.to_string()),
            attachment: m.attachment.map(AttachmentDto::from),
            edited_at_ms: None,
        }
    }
}

impl From<StoredMessage> for MessageDto {
    fn from(s: StoredMessage) -> Self {
        let mut dto = MessageDto::from(s.message);
        dto.edited_at_ms = s.edited_at_ms;
        dto
    }
}

#[derive(Debug, Clone, Serialize)]
struct WifiStatusDto {
    state: String,
    ssid: Option<String>,
    detail: String,
}

#[derive(Debug, Clone, Serialize)]
struct RoomDto {
    ssid: String,
    room_name: String,
    is_open: bool,
}

impl From<DiscoveredRoom> for RoomDto {
    fn from(r: DiscoveredRoom) -> Self {
        Self {
            ssid: r.ssid,
            room_name: r.room_name,
            is_open: r.is_open,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct LogEntryDto {
    timestamp_ms: i64,
    message: String,
}

#[derive(Debug, Clone, Serialize)]
struct InitialStateDto {
    self_peer_id: String,
    self_short_id: String,
    display_name: String,
    listen_addr: String,
    wifi_status: WifiStatusDto,
    peers: Vec<PeerDto>,
    groups: Vec<GroupDto>,
    messages: Vec<MessageDto>,
    reactions: HashMap<String, HashMap<String, Vec<String>>>,
    logs: Vec<LogEntryDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum AppEventDto {
    WifiStatus { status: WifiStatusDto },
    PeerConnected { peer: PeerDto },
    PeerDisconnected { peer_id: String },
    Message { message: MessageDto },
    GroupCreated { group: GroupDto },
    GroupRemoved { group_id: String },
    MessageEdited {
        message_id: String,
        content: String,
        edited_at_ms: i64,
    },
    MessageDeleted { message_id: String },
    Typing {
        peer_id: String,
        display_name: String,
        scope: ScopeDto,
        is_typing: bool,
    },
    Reaction {
        peer_id: String,
        message_id: String,
        emoji: String,
        added: bool,
    },
    VoiceState {
        peer_id: String,
        display_name: String,
        channel_id: Option<String>,
    },
    VoiceAudio {
        peer_id: String,
        sample_rate: u32,
        pcm_base64: String,
    },
    Log { entry: LogEntryDto },
}

struct AppState {
    node: P2pNode,
    storage: Arc<Storage>,
    wifi: WifiManager,
    wifi_status: Arc<Mutex<WifiStatusDto>>,
    logs: Arc<Mutex<Vec<LogEntryDto>>>,
    /// Closing the window hides it to the tray instead of quitting.
    close_to_tray: Arc<AtomicBool>,
    /// Set when the user chose "quit" so the close handler lets the window go.
    quitting: Arc<AtomicBool>,
    tray_hint_shown: Arc<AtomicBool>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn push_log(app: &AppHandle, logs: &Arc<Mutex<Vec<LogEntryDto>>>, message: impl Into<String>) {
    let entry = LogEntryDto {
        timestamp_ms: now_ms(),
        message: message.into(),
    };
    {
        let mut buf = logs.lock().unwrap();
        buf.push(entry.clone());
        if buf.len() > 200 {
            let excess = buf.len() - 200;
            buf.drain(0..excess);
        }
    }
    let _ = app.emit("directcord://event", AppEventDto::Log { entry });
}

fn db_path() -> PathBuf {
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local_app_data)
            .join("DirectCord")
            .join("directcord.db");
    }
    PathBuf::from("directcord.db")
}

fn default_username() -> String {
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "DirectCordUser".to_string())
}

fn update_wifi_status(
    app: &AppHandle,
    status_lock: &Arc<Mutex<WifiStatusDto>>,
    status: WifiStatusDto,
) {
    *status_lock.lock().unwrap() = status.clone();
    let _ = app.emit("directcord://event", AppEventDto::WifiStatus { status });
}

#[tauri::command]
async fn get_initial_state(state: State<'_, AppState>) -> Result<InitialStateDto, String> {
    let peers = state
        .node
        .list_peers()
        .await
        .into_iter()
        .map(PeerDto::from)
        .collect();
    let groups = state
        .node
        .list_groups()
        .await
        .into_iter()
        .map(GroupDto::from)
        .collect();
    let messages = state
        .storage
        .load_recent_stored(1000)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(MessageDto::from)
        .collect();
    let reactions = state.storage.load_reactions().unwrap_or_default();
    let wifi_status = state.wifi_status.lock().unwrap().clone();
    let logs = state.logs.lock().unwrap().clone();

    Ok(InitialStateDto {
        self_peer_id: state.node.peer_id().to_hex(),
        self_short_id: state.node.peer_id().short(),
        display_name: state.node.display_name().await,
        listen_addr: state.node.local_addr().to_string(),
        wifi_status,
        peers,
        groups,
        messages,
        reactions,
        logs,
    })
}

#[tauri::command]
async fn auto_connect_wifi(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    wifi::spawn_auto_wifi_connect(
        app,
        state.node.clone(),
        state.wifi.clone(),
        state.wifi_status.clone(),
        state.logs.clone(),
    );
    Ok(())
}

/// Stop hosting / disconnect Wi-Fi Direct and put the PC back on its previous Wi-Fi.
#[tauri::command]
async fn disconnect_wifi_direct(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    wifi::disconnect(
        app,
        state.wifi.clone(),
        state.wifi_status.clone(),
        state.logs.clone(),
    )
    .await
}

#[tauri::command]
async fn scan_nearby_rooms(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<RoomDto>, String> {
    push_log(&app, &state.logs, "手動スキャン実行中 (約2.5秒)...");
    let rooms = tokio::task::spawn_blocking(directcord_wifidirect::scan_rooms)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    push_log(&app, &state.logs, format!("手動スキャン完了: {}件のDirectCord空間を検出", rooms.len()));
    Ok(rooms.into_iter().map(RoomDto::from).collect())
}

#[tauri::command]
async fn join_open_room(
    app: AppHandle,
    state: State<'_, AppState>,
    ssid: String,
) -> Result<(), String> {
    wifi::join_room_manually(
        app,
        state.node.clone(),
        state.wifi.clone(),
        state.wifi_status.clone(),
        state.logs.clone(),
        ssid,
    )
    .await
}

#[tauri::command]
async fn send_chat_message(
    state: State<'_, AppState>,
    scope: ScopeDto,
    content: String,
    reply_to: Option<String>,
) -> Result<MessageDto, String> {
    let proto_scope = scope.to_proto()?;
    let reply_uuid = reply_to.and_then(|s| Uuid::parse_str(&s).ok());
    let msg = state
        .node
        .send_message(proto_scope, content, reply_uuid)
        .await
        .map_err(|e| e.to_string())?;
    let _ = state.storage.save_message(&msg, state.node.peer_id());
    Ok(msg.into())
}

#[tauri::command]
async fn send_file_base64(
    app: AppHandle,
    state: State<'_, AppState>,
    scope: ScopeDto,
    file_name: String,
    mime_type: String,
    caption: String,
    data_base64: String,
    reply_to: Option<String>,
) -> Result<MessageDto, String> {
    // base64 inflates by 4/3; reject oversized payloads before decoding.
    if data_base64.len() > MAX_ATTACHMENT_SIZE / 3 * 4 + 8 {
        return Err("ファイルサイズ上限 (50MB) を超えています".into());
    }
    let bytes = B64
        .decode(data_base64.as_bytes())
        .map_err(|e| format!("base64デコードエラー: {e}"))?;
    send_file_bytes(&app, &state, scope, file_name, mime_type, caption, bytes, reply_to).await
}

/// Send a file straight from disk (clipboard-pasted files from Explorer).
#[tauri::command]
async fn send_file_path(
    app: AppHandle,
    state: State<'_, AppState>,
    scope: ScopeDto,
    path: String,
    caption: String,
    reply_to: Option<String>,
) -> Result<MessageDto, String> {
    let path = PathBuf::from(path);
    let meta = std::fs::metadata(&path).map_err(|e| format!("ファイルを開けません: {e}"))?;
    if !meta.is_file() {
        return Err("フォルダは送信できません".into());
    }
    if (meta.len() as usize) > MAX_ATTACHMENT_SIZE {
        return Err("ファイルサイズ上限 (50MB) を超えています".into());
    }
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let mime_type = guess_mime(&file_name).to_string();
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| format!("ファイル読み込みエラー: {e}"))?;
    send_file_bytes(&app, &state, scope, file_name, mime_type, caption, bytes, reply_to).await
}

#[allow(clippy::too_many_arguments)]
async fn send_file_bytes(
    app: &AppHandle,
    state: &AppState,
    scope: ScopeDto,
    file_name: String,
    mime_type: String,
    caption: String,
    bytes: Vec<u8>,
    reply_to: Option<String>,
) -> Result<MessageDto, String> {
    if bytes.len() > MAX_ATTACHMENT_SIZE {
        return Err("ファイルサイズ上限 (50MB) を超えています".into());
    }
    let proto_scope = scope.to_proto()?;
    let reply_uuid = reply_to.and_then(|s| Uuid::parse_str(&s).ok());

    let msg = state
        .node
        .send_file(
            proto_scope,
            file_name.clone(),
            mime_type,
            caption,
            bytes.clone(),
            reply_uuid,
        )
        .await
        .map_err(|e| e.to_string())?;

    if let Some(att) = &msg.attachment {
        let _ = state.storage.save_attachment_bytes(att.file_id, &bytes);
    }
    let _ = state.storage.save_message(&msg, state.node.peer_id());
    push_log(
        app,
        &state.logs,
        format!("ファイル送信完了: {file_name} ({} KB)", bytes.len() / 1024),
    );
    Ok(msg.into())
}

fn guess_mime(file_name: &str) -> &'static str {
    let ext = file_name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "txt" | "log" | "md" | "csv" => "text/plain",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, Clone, Serialize)]
struct LocalFileDto {
    path: String,
    name: String,
    size: u64,
    mime_type: String,
}

/// Files currently on the clipboard (copied in Explorer with Ctrl+C).
#[tauri::command]
async fn read_clipboard_files() -> Result<Vec<LocalFileDto>, String> {
    let paths = tokio::task::spawn_blocking(clipboard::read_file_paths)
        .await
        .map_err(|e| e.to_string())?;
    Ok(paths
        .into_iter()
        .filter_map(|p| {
            let meta = std::fs::metadata(&p).ok()?;
            if !meta.is_file() {
                return None;
            }
            let name = p.file_name()?.to_string_lossy().into_owned();
            Some(LocalFileDto {
                mime_type: guess_mime(&name).to_string(),
                path: p.to_string_lossy().into_owned(),
                name,
                size: meta.len(),
            })
        })
        .collect())
}

/// Read a local file for an in-app preview (images pasted from Explorer).
#[tauri::command]
async fn read_local_file_base64(path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 20 * 1024 * 1024 {
        return Err("プレビューするには大きすぎます".into());
    }
    let bytes = tokio::fs::read(&path).await.map_err(|e| e.to_string())?;
    Ok(B64.encode(bytes))
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn notify_desktop(app: &AppHandle, title: &str, body: &str) {
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
}

/// Show a Windows toast notification and flash the taskbar button.
#[tauri::command]
async fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    let title: String = title.chars().take(80).collect();
    let body: String = body.chars().take(240).collect();
    notify_desktop(&app, &title, &body);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    Ok(())
}

#[tauri::command]
async fn set_close_to_tray(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.close_to_tray.store(enabled, Ordering::SeqCst);
    Ok(())
}

/// Reflect the unread count in the tray tooltip.
#[tauri::command]
async fn set_unread_count(app: AppHandle, count: u32) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("main") {
        let tip = if count > 0 {
            format!("DirectCord — 未読 {count} 件")
        } else {
            "DirectCord".to_string()
        };
        let _ = tray.set_tooltip(Some(tip));
    }
    Ok(())
}

#[tauri::command]
async fn quit_app(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.quitting.store(true, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "DirectCord を開く", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("DirectCord")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => {
                app.state::<AppState>().quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

#[tauri::command]
async fn read_attachment_base64(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<String, String> {
    let uuid = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let bytes = state
        .storage
        .load_attachment_bytes(uuid)
        .map_err(|e| e.to_string())?;
    Ok(B64.encode(bytes))
}

#[tauri::command]
async fn send_reaction(
    state: State<'_, AppState>,
    scope: ScopeDto,
    message_id: String,
    emoji: String,
    added: bool,
) -> Result<(), String> {
    let proto_scope = scope.to_proto()?;
    let mid = Uuid::parse_str(&message_id).map_err(|e| e.to_string())?;
    let _ = state
        .storage
        .save_reaction(mid, state.node.peer_id(), &emoji, added);
    let _ = state
        .node
        .send_reaction(proto_scope, mid, emoji, added)
        .await;
    Ok(())
}

#[tauri::command]
async fn create_group(
    state: State<'_, AppState>,
    name: String,
    members: Vec<String>,
) -> Result<GroupDto, String> {
    let group = state
        .node
        .create_group(name, parse_peer_ids(members))
        .await
        .map_err(|e| e.to_string())?;
    let _ = state.storage.save_group(&group);
    Ok(group.into())
}

#[tauri::command]
async fn send_typing(
    state: State<'_, AppState>,
    scope: ScopeDto,
    is_typing: bool,
) -> Result<(), String> {
    let proto_scope = scope.to_proto()?;
    let _ = state.node.send_typing(proto_scope, is_typing).await;
    Ok(())
}

#[tauri::command]
async fn join_voice(
    app: AppHandle,
    state: State<'_, AppState>,
    channel_id: String,
) -> Result<(), String> {
    state
        .node
        .set_voice_channel(Some(channel_id.clone()))
        .await
        .map_err(|e| e.to_string())?;
    push_log(&app, &state.logs, format!("ボイスチャンネル参加: {channel_id}"));
    Ok(())
}

#[tauri::command]
async fn leave_voice(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state
        .node
        .set_voice_channel(None)
        .await
        .map_err(|e| e.to_string())?;
    push_log(&app, &state.logs, "ボイスチャンネルから退出");
    Ok(())
}

#[tauri::command]
async fn send_voice_frame(
    state: State<'_, AppState>,
    sample_rate: u32,
    pcm_base64: String,
) -> Result<(), String> {
    if let Ok(bytes) = B64.decode(pcm_base64.as_bytes()) {
        state.node.send_voice_audio(sample_rate, &bytes).await;
    }
    Ok(())
}

#[tauri::command]
async fn set_display_name(state: State<'_, AppState>, name: String) -> Result<String, String> {
    let applied = state.node.set_display_name(name).await;
    state
        .storage
        .update_display_name(&applied)
        .map_err(|e| e.to_string())?;
    Ok(applied)
}

fn parse_uuid(s: &str) -> Result<Uuid, String> {
    Uuid::parse_str(s).map_err(|e| e.to_string())
}

/// Ensure the local node authored `message_id` before editing / deleting it.
fn ensure_own_message(state: &AppState, message_id: Uuid) -> Result<(), String> {
    match state.storage.message_sender(message_id).map_err(|e| e.to_string())? {
        Some(sender) if sender == state.node.peer_id() => Ok(()),
        Some(_) => Err("自分のメッセージのみ編集・削除できます".into()),
        None => Err("メッセージが見つかりません".into()),
    }
}

#[tauri::command]
async fn edit_message(
    state: State<'_, AppState>,
    scope: ScopeDto,
    message_id: String,
    content: String,
) -> Result<i64, String> {
    let mid = parse_uuid(&message_id)?;
    ensure_own_message(&state, mid)?;
    let content = content.trim().to_string();
    let edited_at = state
        .node
        .edit_message(scope.to_proto()?, mid, content.clone())
        .await
        .map_err(|e| e.to_string())?;
    state
        .storage
        .edit_message(mid, &content, edited_at)
        .map_err(|e| e.to_string())?;
    Ok(edited_at)
}

#[tauri::command]
async fn delete_message(
    state: State<'_, AppState>,
    scope: ScopeDto,
    message_id: String,
) -> Result<(), String> {
    let mid = parse_uuid(&message_id)?;
    ensure_own_message(&state, mid)?;
    state
        .node
        .delete_message(scope.to_proto()?, mid)
        .await
        .map_err(|e| e.to_string())?;
    state
        .storage
        .delete_message(mid)
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn parse_peer_ids(ids: Vec<String>) -> Vec<PeerId> {
    ids.iter().filter_map(|m| PeerId::from_hex(m).ok()).collect()
}

#[tauri::command]
async fn update_group(
    state: State<'_, AppState>,
    group_id: String,
    name: Option<String>,
    members: Option<Vec<String>>,
) -> Result<GroupDto, String> {
    let group = state
        .node
        .update_group(&group_id, name, members.map(parse_peer_ids))
        .await
        .map_err(|e| e.to_string())?;
    let _ = state.storage.save_group(&group);
    Ok(group.into())
}

#[tauri::command]
async fn leave_group(state: State<'_, AppState>, group_id: String) -> Result<(), String> {
    state
        .node
        .leave_group(&group_id)
        .await
        .map_err(|e| e.to_string())?;
    let _ = state.storage.delete_group(&group_id);
    Ok(())
}

fn downloads_dir() -> PathBuf {
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("Downloads").join("DirectCord")
}

/// Copy a received attachment into `Downloads\DirectCord`, never overwriting existing files.
#[tauri::command]
async fn save_attachment(
    state: State<'_, AppState>,
    file_id: String,
    file_name: String,
) -> Result<String, String> {
    let uuid = parse_uuid(&file_id)?;
    let bytes = state
        .storage
        .load_attachment_bytes(uuid)
        .map_err(|e| e.to_string())?;
    let dir = downloads_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let safe = sanitize_file_name(&file_name);
    let (stem, ext) = match safe.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (safe.clone(), String::new()),
    };
    let mut path = dir.join(&safe);
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Open the DirectCord downloads folder in Explorer.
#[tauri::command]
async fn open_downloads_folder() -> Result<(), String> {
    let dir = downloads_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    open_with_shell(dir.as_os_str())
}

/// Open an http(s) link from a chat message in the default browser.
#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    let valid = (url.starts_with("https://") || url.starts_with("http://"))
        && url.len() <= 2048
        && !url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '`' | '^' | '<' | '>'));
    if !valid {
        return Err("このリンクは開けません".into());
    }
    open_with_shell(std::ffi::OsStr::new(&url))
}

fn open_with_shell(target: &std::ffi::OsStr) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let program = "explorer";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let program = "xdg-open";
    std::process::Command::new(program)
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn clear_chat_history(state: State<'_, AppState>) -> Result<(), String> {
    state.storage.clear_history().map_err(|e| e.to_string())
}

#[tauri::command]
async fn connect_manual_addr(state: State<'_, AppState>, addr: String) -> Result<(), String> {
    let sock: SocketAddr = addr
        .parse()
        .map_err(|_| "IP:Port 形式で入力してください (例: 192.168.137.1:45679)".to_string())?;
    state
        .node
        .connect_peer(sock)
        .await
        .map_err(|e| e.to_string())
}

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let app = tauri::Builder::default()
        // Must be the first plugin: a second launch just brings the running window back.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let storage = Arc::new(Storage::open(db_path())?);
            let (identity, display_name) = storage.load_or_create_profile(&default_username())?;
            let saved_groups = storage.list_groups().unwrap_or_default();
            let logs = Arc::new(Mutex::new(Vec::<LogEntryDto>::new()));

            let (node, used_fallback_port) = tauri::async_runtime::block_on(async {
                let config = NodeConfig {
                    bind_addr: SocketAddr::V4(SocketAddrV4::new(
                        Ipv4Addr::UNSPECIFIED,
                        DEFAULT_QUIC_PORT,
                    )),
                    discovery_port: DEFAULT_DISCOVERY_PORT,
                    display_name,
                    enable_discovery: true,
                };
                let (node, fallback_used) =
                    match P2pNode::start(identity.clone(), config.clone()).await {
                        Ok(n) => (n, false),
                        Err(_) => {
                            let mut fallback = config;
                            fallback.bind_addr =
                                SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0));
                            (P2pNode::start(identity, fallback).await?, true)
                        }
                    };
                node.seed_groups(saved_groups).await;
                anyhow::Ok((node, fallback_used))
            })?;

            push_log(
                app.handle(),
                &logs,
                format!(
                    "QUICノード起動: {} (ID: #{})",
                    node.local_addr(),
                    node.peer_id().short()
                ),
            );
            if used_fallback_port {
                push_log(
                    app.handle(),
                    &logs,
                    "注意: ポート45679が使用中のため別ポートで起動しました",
                );
            }

            let wifi = WifiManager::default();
            let wifi_status = Arc::new(Mutex::new(WifiStatusDto {
                state: "connecting".into(),
                ssid: None,
                detail: "Wi-Fi Direct 初期化中...".into(),
            }));

            let mut rx = node.subscribe();
            let app_handle = app.handle().clone();
            let storage_clone = storage.clone();
            let logs_clone = logs.clone();
            let local_peer = node.peer_id();
            tauri::async_runtime::spawn(async move {
                loop {
                    let ev = match rx.recv().await {
                        Ok(ev) => ev,
                        // A burst (e.g. voice frames) overflowed the channel: skip, don't die.
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::warn!("UI event forwarder lagged; skipped {skipped} events");
                            continue;
                        }
                        Err(_) => break,
                    };
                    match ev {
                        NodeEvent::PeerConnected(p) => {
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::PeerConnected { peer: p.into() },
                            );
                        }
                        NodeEvent::PeerDisconnected(pid) => {
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::PeerDisconnected {
                                    peer_id: pid.to_hex(),
                                },
                            );
                        }
                        NodeEvent::MessageReceived(msg) => {
                            let _ = storage_clone.save_message(&msg, local_peer);
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::Message {
                                    message: msg.into(),
                                },
                            );
                        }
                        NodeEvent::FileReceived { message, data } => {
                            if let Some(att) = &message.attachment {
                                let _ = storage_clone.save_attachment_bytes(att.file_id, &data);
                                push_log(
                                    &app_handle,
                                    &logs_clone,
                                    format!(
                                        "ファイル受信: {} ({} KB) from {}",
                                        att.file_name,
                                        data.len() / 1024,
                                        message.sender_name
                                    ),
                                );
                            }
                            let _ = storage_clone.save_message(&message, local_peer);
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::Message {
                                    message: message.into(),
                                },
                            );
                        }
                        NodeEvent::GroupCreated(g) => {
                            let _ = storage_clone.save_group(&g);
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::GroupCreated { group: g.into() },
                            );
                        }
                        NodeEvent::GroupRemoved { group_id } => {
                            let _ = storage_clone.delete_group(&group_id);
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::GroupRemoved { group_id },
                            );
                        }
                        NodeEvent::MessageEdited {
                            peer_id,
                            message_id,
                            content,
                            edited_at_ms,
                        } => {
                            // Only the original author may edit a message.
                            if storage_clone.message_sender(message_id).ok().flatten() != Some(peer_id) {
                                continue;
                            }
                            if storage_clone
                                .edit_message(message_id, &content, edited_at_ms)
                                .unwrap_or(false)
                            {
                                let _ = app_handle.emit(
                                    "directcord://event",
                                    AppEventDto::MessageEdited {
                                        message_id: message_id.to_string(),
                                        content,
                                        edited_at_ms,
                                    },
                                );
                            }
                        }
                        NodeEvent::MessageDeleted { peer_id, message_id } => {
                            if storage_clone.message_sender(message_id).ok().flatten() != Some(peer_id) {
                                continue;
                            }
                            if storage_clone.delete_message(message_id).unwrap_or(false) {
                                let _ = app_handle.emit(
                                    "directcord://event",
                                    AppEventDto::MessageDeleted {
                                        message_id: message_id.to_string(),
                                    },
                                );
                            }
                        }
                        NodeEvent::Typing {
                            peer_id,
                            display_name,
                            scope,
                            is_typing,
                        } => {
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::Typing {
                                    peer_id: peer_id.to_hex(),
                                    display_name,
                                    scope: scope.into(),
                                    is_typing,
                                },
                            );
                        }
                        NodeEvent::ReactionReceived {
                            peer_id,
                            message_id,
                            emoji,
                            added,
                        } => {
                            let _ = storage_clone.save_reaction(message_id, peer_id, &emoji, added);
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::Reaction {
                                    peer_id: peer_id.to_hex(),
                                    message_id: message_id.to_string(),
                                    emoji,
                                    added,
                                },
                            );
                        }
                        NodeEvent::VoiceStateChanged {
                            peer_id,
                            display_name,
                            channel_id,
                        } => {
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::VoiceState {
                                    peer_id: peer_id.to_hex(),
                                    display_name,
                                    channel_id,
                                },
                            );
                        }
                        NodeEvent::VoiceAudioReceived {
                            peer_id,
                            sample_rate,
                            pcm_i16_le,
                        } => {
                            let _ = app_handle.emit(
                                "directcord://event",
                                AppEventDto::VoiceAudio {
                                    peer_id: peer_id.to_hex(),
                                    sample_rate,
                                    pcm_base64: B64.encode(pcm_i16_le),
                                },
                            );
                        }
                        NodeEvent::Log(msg) => {
                            push_log(&app_handle, &logs_clone, msg);
                        }
                    }
                }
            });

            if let Err(e) = build_tray(app) {
                push_log(app.handle(), &logs, format!("タスクトレイの初期化に失敗: {e}"));
            }

            // Recover from a previous run that was killed while joined to a legacy AP,
            // then start the zero-config connection.
            {
                let app_handle = app.handle().clone();
                let node = node.clone();
                let wifi = wifi.clone();
                let wifi_status = wifi_status.clone();
                let logs = logs.clone();
                tauri::async_runtime::spawn(async move {
                    if let Ok(Some(msg)) =
                        tokio::task::spawn_blocking(wifi::recover_previous_session).await
                    {
                        push_log(&app_handle, &logs, msg);
                    }
                    wifi::spawn_auto_wifi_connect(app_handle, node, wifi, wifi_status, logs);
                });
            }

            app.manage(AppState {
                node,
                storage,
                wifi,
                wifi_status,
                logs,
                close_to_tray: Arc::new(AtomicBool::new(true)),
                quitting: Arc::new(AtomicBool::new(false)),
                tray_hint_shown: Arc::new(AtomicBool::new(false)),
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let state = app.state::<AppState>();
                if state.close_to_tray.load(Ordering::SeqCst)
                    && !state.quitting.load(Ordering::SeqCst)
                {
                    api.prevent_close();
                    let _ = window.hide();
                    if !state.tray_hint_shown.swap(true, Ordering::SeqCst) {
                        notify_desktop(
                            app,
                            "DirectCord はタスクトレイで動作中です",
                            "メッセージの受信を続けます。終了するにはトレイアイコンを右クリック →「終了」",
                        );
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_initial_state,
            auto_connect_wifi,
            scan_nearby_rooms,
            join_open_room,
            send_chat_message,
            send_file_base64,
            read_attachment_base64,
            send_reaction,
            create_group,
            send_typing,
            join_voice,
            leave_voice,
            send_voice_frame,
            set_display_name,
            clear_chat_history,
            connect_manual_addr,
            edit_message,
            delete_message,
            update_group,
            leave_group,
            save_attachment,
            open_downloads_folder,
            open_external_url,
            disconnect_wifi_direct,
            send_file_path,
            read_clipboard_files,
            read_local_file_base64,
            notify,
            set_close_to_tray,
            set_unread_count,
            quit_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building DirectCord desktop application");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            // Leave Wi-Fi Direct cleanly so the PC is back on its normal Wi-Fi after quitting.
            if let Some(state) = app.try_state::<AppState>() {
                let _ = state.wifi.teardown();
                state.node.shutdown();
            }
        }
    });
}
