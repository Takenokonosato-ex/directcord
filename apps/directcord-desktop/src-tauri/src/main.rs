#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use directcord_net::{NodeConfig, NodeEvent, P2pNode, PeerInfo, DEFAULT_DISCOVERY_PORT, DEFAULT_QUIC_PORT};
use directcord_protocol::{ChatMessage, ChatScope, GroupInfo, PeerId};
use directcord_storage::Storage;
use directcord_wifidirect::{AutoConnectOutcome, WiFiDirectHost};
use serde::{Deserialize, Serialize};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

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
struct MessageDto {
    id: String,
    timestamp_ms: i64,
    sender_id: String,
    sender_short: String,
    sender_name: String,
    scope: ScopeDto,
    content: String,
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
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct WifiStatusDto {
    state: String,
    ssid: Option<String>,
    detail: String,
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
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum AppEventDto {
    WifiStatus { status: WifiStatusDto },
    PeerConnected { peer: PeerDto },
    PeerDisconnected { peer_id: String },
    Message { message: MessageDto },
    GroupCreated { group: GroupDto },
    Typing {
        peer_id: String,
        display_name: String,
        scope: ScopeDto,
        is_typing: bool,
    },
}

struct AppState {
    node: P2pNode,
    storage: Arc<Storage>,
    wifi_host: Arc<Mutex<Option<WiFiDirectHost>>>,
    wifi_status: Arc<Mutex<WifiStatusDto>>,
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

fn spawn_auto_wifi_connect(
    app: AppHandle,
    node: P2pNode,
    wifi_host: Arc<Mutex<Option<WiFiDirectHost>>>,
    wifi_status: Arc<Mutex<WifiStatusDto>>,
) {
    let tag = node.peer_id().short();
    tauri::async_runtime::spawn(async move {
        // Stop any existing host before re-scanning
        {
            let mut guard = wifi_host.lock().unwrap();
            *guard = None;
        }

        update_wifi_status(
            &app,
            &wifi_status,
            WifiStatusDto {
                state: "connecting".into(),
                ssid: None,
                detail: "周囲のオープン空間をスキャン中...".into(),
            },
        );

        let result = tokio::task::spawn_blocking(move || {
            directcord_wifidirect::auto_join_or_host(&tag)
        })
        .await;

        match result {
            Ok(Ok(AutoConnectOutcome::Hosting(host))) => {
                let ssid = host.info.ssid.clone();
                let status_str = host.info.status.clone();
                *wifi_host.lock().unwrap() = Some(host);
                update_wifi_status(
                    &app,
                    &wifi_status,
                    WifiStatusDto {
                        state: "hosting".into(),
                        ssid: Some(ssid.clone()),
                        detail: format!("オープン空間ホスト稼働中 ({status_str})"),
                    },
                );
            }
            Ok(Ok(AutoConnectOutcome::Joined { ssid })) => {
                update_wifi_status(
                    &app,
                    &wifi_status,
                    WifiStatusDto {
                        state: "joined".into(),
                        ssid: Some(ssid),
                        detail: "オープン空間へ自動接続済み（パスワード不要）".into(),
                    },
                );
                // Fast-path: wait for DHCP IP then proactively dial the standard Windows Wi-Fi Direct GO IP
                tokio::time::sleep(Duration::from_secs(4)).await;
                if let Ok(go_addr) = format!("192.168.137.1:{DEFAULT_QUIC_PORT}").parse::<SocketAddr>() {
                    let _ = node.connect_peer(go_addr).await;
                }
            }
            Ok(Err(e)) => {
                update_wifi_status(
                    &app,
                    &wifi_status,
                    WifiStatusDto {
                        state: "error".into(),
                        ssid: None,
                        detail: format!("Wi-Fi Direct 待機エラー: {e}"),
                    },
                );
            }
            Err(e) => {
                update_wifi_status(
                    &app,
                    &wifi_status,
                    WifiStatusDto {
                        state: "error".into(),
                        ssid: None,
                        detail: format!("内部タスクエラー: {e}"),
                    },
                );
            }
        }
    });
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
        .load_recent_messages(300)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(MessageDto::from)
        .collect();
    let wifi_status = state.wifi_status.lock().unwrap().clone();

    Ok(InitialStateDto {
        self_peer_id: state.node.peer_id().to_hex(),
        self_short_id: state.node.peer_id().short(),
        display_name: state.node.display_name().await,
        listen_addr: state.node.local_addr().to_string(),
        wifi_status,
        peers,
        groups,
        messages,
    })
}

#[tauri::command]
async fn auto_connect_wifi(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    spawn_auto_wifi_connect(
        app,
        state.node.clone(),
        state.wifi_host.clone(),
        state.wifi_status.clone(),
    );
    Ok(())
}

#[tauri::command]
async fn send_broadcast(state: State<'_, AppState>, content: String) -> Result<MessageDto, String> {
    let msg = state
        .node
        .send_broadcast(content)
        .await
        .map_err(|e| e.to_string())?;
    let _ = state.storage.save_message(&msg, state.node.peer_id());
    Ok(msg.into())
}

#[tauri::command]
async fn send_group(
    state: State<'_, AppState>,
    group_id: String,
    content: String,
) -> Result<MessageDto, String> {
    let msg = state
        .node
        .send_group(&group_id, content)
        .await
        .map_err(|e| e.to_string())?;
    let _ = state.storage.save_message(&msg, state.node.peer_id());
    Ok(msg.into())
}

#[tauri::command]
async fn send_direct(
    state: State<'_, AppState>,
    target_peer_id: String,
    content: String,
) -> Result<MessageDto, String> {
    let target = PeerId::from_hex(&target_peer_id).map_err(|e| e.to_string())?;
    let msg = state
        .node
        .send_direct(target, content)
        .await
        .map_err(|e| e.to_string())?;
    let _ = state.storage.save_message(&msg, state.node.peer_id());
    Ok(msg.into())
}

#[tauri::command]
async fn create_group(
    state: State<'_, AppState>,
    name: String,
    members: Vec<String>,
) -> Result<GroupDto, String> {
    let mut peer_ids = Vec::new();
    for m in members {
        if let Ok(pid) = PeerId::from_hex(&m) {
            peer_ids.push(pid);
        }
    }
    let group = state
        .node
        .create_group(name, peer_ids)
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
    let proto_scope = match scope {
        ScopeDto::Broadcast => ChatScope::Broadcast,
        ScopeDto::Group { group_id } => ChatScope::Group { group_id },
        ScopeDto::Direct { peer_id } => ChatScope::Direct {
            target: PeerId::from_hex(&peer_id).map_err(|e| e.to_string())?,
        },
    };
    let _ = state.node.send_typing(proto_scope, is_typing).await;
    Ok(())
}

#[tauri::command]
async fn set_display_name(state: State<'_, AppState>, name: String) -> Result<(), String> {
    state.node.set_display_name(&name).await;
    state
        .storage
        .update_display_name(&name)
        .map_err(|e| e.to_string())?;
    Ok(())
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

    tauri::Builder::default()
        .setup(|app| {
            let storage = Arc::new(Storage::open(db_path())?);
            let (identity, display_name) = storage.load_or_create_profile(&default_username())?;
            let saved_groups = storage.list_groups().unwrap_or_default();

            let node = tauri::async_runtime::block_on(async {
                let config = NodeConfig {
                    bind_addr: SocketAddr::V4(SocketAddrV4::new(
                        Ipv4Addr::UNSPECIFIED,
                        DEFAULT_QUIC_PORT,
                    )),
                    discovery_port: DEFAULT_DISCOVERY_PORT,
                    display_name,
                    enable_discovery: true,
                };
                // Fallback to ephemeral port if 45679 is already bound (e.g. 2nd instance on same PC)
                let node = match P2pNode::start(identity.clone(), config.clone()).await {
                    Ok(n) => n,
                    Err(_) => {
                        let mut fallback = config;
                        fallback.bind_addr =
                            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0));
                        P2pNode::start(identity, fallback).await?
                    }
                };
                node.seed_groups(saved_groups).await;
                anyhow::Ok(node)
            })?;

            let wifi_host = Arc::new(Mutex::new(None));
            let wifi_status = Arc::new(Mutex::new(WifiStatusDto {
                state: "connecting".into(),
                ssid: None,
                detail: "Wi-Fi Direct 初期化中...".into(),
            }));

            // Forward P2P node events to frontend & persist to SQLite
            let mut rx = node.subscribe();
            let app_handle = app.handle().clone();
            let storage_clone = storage.clone();
            let local_peer = node.peer_id();
            tauri::async_runtime::spawn(async move {
                while let Ok(ev) = rx.recv().await {
                    let dto = match ev {
                        NodeEvent::PeerConnected(p) => AppEventDto::PeerConnected { peer: p.into() },
                        NodeEvent::PeerDisconnected(pid) => AppEventDto::PeerDisconnected {
                            peer_id: pid.to_hex(),
                        },
                        NodeEvent::MessageReceived(msg) => {
                            let _ = storage_clone.save_message(&msg, local_peer);
                            AppEventDto::Message {
                                message: msg.into(),
                            }
                        }
                        NodeEvent::GroupCreated(g) => {
                            let _ = storage_clone.save_group(&g);
                            AppEventDto::GroupCreated { group: g.into() }
                        }
                        NodeEvent::Typing {
                            peer_id,
                            display_name,
                            scope,
                            is_typing,
                        } => AppEventDto::Typing {
                            peer_id: peer_id.to_hex(),
                            display_name,
                            scope: scope.into(),
                            is_typing,
                        },
                    };
                    let _ = app_handle.emit("directcord://event", dto);
                }
            });

            // Automatically join nearby open Wi-Fi Direct space or host one (zero password!)
            spawn_auto_wifi_connect(
                app.handle().clone(),
                node.clone(),
                wifi_host.clone(),
                wifi_status.clone(),
            );

            app.manage(AppState {
                node,
                storage,
                wifi_host,
                wifi_status,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_initial_state,
            auto_connect_wifi,
            send_broadcast,
            send_group,
            send_direct,
            create_group,
            send_typing,
            set_display_name,
            connect_manual_addr
        ])
        .run(tauri::generate_context!())
        .expect("error while running DirectCord desktop application");
}
