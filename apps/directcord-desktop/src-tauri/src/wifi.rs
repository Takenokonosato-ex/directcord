//! Wi-Fi Direct connection lifecycle: P2P first (keeps the normal Wi-Fi up), legacy AP join as a
//! fallback (remembers and restores the previous Wi-Fi), hosting when nobody is around, and
//! cleanup on exit / crash recovery on the next start.

use crate::{push_log, update_wifi_status, LogEntryDto, WifiStatusDto};
use directcord_net::{P2pNode, DEFAULT_QUIC_PORT};
use directcord_wifidirect::{P2pLink, WiFiDirectHost};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::AppHandle;

/// Default address of a Windows Wi-Fi Direct group owner.
const DEFAULT_GO_IP: &str = "192.168.137.1";
const P2P_CONNECT_TIMEOUT: Duration = Duration::from_secs(25);

type Logs = Arc<Mutex<Vec<LogEntryDto>>>;

struct LegacyJoin {
    ssid: String,
    previous: Option<String>,
}

#[derive(Default)]
struct Inner {
    host: Option<WiFiDirectHost>,
    p2p: Option<P2pLink>,
    legacy: Option<LegacyJoin>,
}

#[derive(Clone, Default)]
pub struct WifiManager {
    inner: Arc<Mutex<Inner>>,
    generation: Arc<AtomicU64>,
}

fn restore_file() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("DirectCord").join("restore_wifi.txt")
}

fn write_restore_file(previous: &str, ssid: &str) {
    let path = restore_file();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, format!("{previous}\n{ssid}\n"));
}

fn clear_restore_file() {
    let _ = std::fs::remove_file(restore_file());
}

/// If the previous run joined a legacy DirectCord AP and never got to clean up (crash, forced
/// shutdown), put the PC back on its normal Wi-Fi. Returns a log line when something was done.
pub fn recover_previous_session() -> Option<String> {
    let text = std::fs::read_to_string(restore_file()).ok()?;
    clear_restore_file();
    let mut lines = text.lines();
    let previous = lines.next().unwrap_or("").trim().to_string();
    let ssid = lines.next().unwrap_or("").trim().to_string();
    if !ssid.is_empty() {
        directcord_wifidirect::forget_room_profile(&ssid);
    }
    if previous.is_empty() {
        return None;
    }
    let current = directcord_wifidirect::current_wifi_profile();
    let on_direct = current
        .as_deref()
        .map(directcord_wifidirect::is_direct_profile)
        .unwrap_or(true);
    if !on_direct {
        return None;
    }
    Some(match directcord_wifidirect::restore_wifi(&previous) {
        Ok(()) => format!("前回終了時のWi-Fi「{previous}」へ復帰しました"),
        Err(e) => format!("前回のWi-Fi「{previous}」への復帰に失敗: {e}"),
    })
}

impl WifiManager {
    fn bump_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn is_current(&self, generation: u64) -> bool {
        self.generation.load(Ordering::SeqCst) == generation
    }

    /// Stop hosting, release any P2P link and leave a legacy AP (restoring the previous Wi-Fi).
    /// Blocking: may run `netsh`.
    pub fn teardown(&self) -> Option<String> {
        let (host, p2p, legacy) = {
            let mut inner = self.inner.lock().unwrap();
            (inner.host.take(), inner.p2p.take(), inner.legacy.take())
        };
        drop(host);
        drop(p2p);
        let legacy = legacy?;
        directcord_wifidirect::forget_room_profile(&legacy.ssid);
        clear_restore_file();
        let previous = legacy.previous?;
        Some(match directcord_wifidirect::restore_wifi(&previous) {
            Ok(()) => format!("元のWi-Fi「{previous}」へ復帰しました"),
            Err(e) => format!("元のWi-Fi「{previous}」への復帰に失敗: {e}"),
        })
    }

    /// Join a legacy DirectCord AP. This takes over the station adapter, so the current Wi-Fi
    /// profile is recorded (in memory and on disk) to be restored later. Blocking.
    fn join_legacy(&self, ssid: &str) -> anyhow::Result<Option<String>> {
        let previous = directcord_wifidirect::current_wifi_profile()
            .filter(|p| !directcord_wifidirect::is_direct_profile(p));
        if let Some(prev) = &previous {
            write_restore_file(prev, ssid);
        }
        if let Err(e) = directcord_wifidirect::connect_open_room(ssid) {
            directcord_wifidirect::forget_room_profile(ssid);
            if let Some(prev) = &previous {
                let _ = directcord_wifidirect::restore_wifi(prev);
            }
            clear_restore_file();
            return Err(e);
        }
        self.inner.lock().unwrap().legacy = Some(LegacyJoin {
            ssid: ssid.to_string(),
            previous: previous.clone(),
        });
        Ok(previous)
    }
}

enum Outcome {
    Hosting {
        found: usize,
        ssid: String,
        status: String,
    },
    P2p {
        peer_name: String,
        ip: String,
    },
    Legacy {
        ssid: String,
        previous: Option<String>,
        p2p_error: Option<String>,
    },
}

fn status(state: &str, ssid: Option<String>, detail: impl Into<String>) -> WifiStatusDto {
    WifiStatusDto {
        state: state.into(),
        ssid,
        detail: detail.into(),
    }
}

pub fn spawn_gateway_retry(app: AppHandle, node: P2pNode, logs: Logs, ip: String) {
    tauri::async_runtime::spawn(async move {
        let Ok(go_addr) = format!("{ip}:{DEFAULT_QUIC_PORT}").parse::<SocketAddr>() else {
            return;
        };
        for attempt in 1..=5 {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if !node.list_peers().await.is_empty() {
                return;
            }
            push_log(
                &app,
                &logs,
                format!("ホスト ({go_addr}) へ接続試行 ({attempt}/5)..."),
            );
            match node.connect_peer(go_addr).await {
                Ok(_) => {
                    push_log(&app, &logs, format!("ホスト ({go_addr}) への直接接続に成功"));
                    return;
                }
                Err(e) => push_log(&app, &logs, format!("接続待機中 ({attempt}/5): {e}")),
            }
        }
    });
}

/// Watch a P2P link and reconnect automatically when it drops.
fn spawn_p2p_monitor(
    app: AppHandle,
    node: P2pNode,
    wifi: WifiManager,
    status_lock: Arc<Mutex<WifiStatusDto>>,
    logs: Logs,
    generation: u64,
) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if !wifi.is_current(generation) {
                return;
            }
            let alive = wifi
                .inner
                .lock()
                .unwrap()
                .p2p
                .as_ref()
                .map(|l| l.is_alive())
                .unwrap_or(false);
            if !alive {
                push_log(&app, &logs, "Wi-Fi Direct (P2P) リンクが切断されました。再接続します...");
                spawn_auto_wifi_connect(app, node, wifi, status_lock, logs);
                return;
            }
        }
    });
}

/// Zero-config connect: P2P to a nearby host if any (normal Wi-Fi stays up), else legacy AP join
/// (previous Wi-Fi restored on exit), else host an open space.
pub fn spawn_auto_wifi_connect(
    app: AppHandle,
    node: P2pNode,
    wifi: WifiManager,
    status_lock: Arc<Mutex<WifiStatusDto>>,
    logs: Logs,
) {
    let tag = node.peer_id().short();
    let generation = wifi.bump_generation();
    tauri::async_runtime::spawn(async move {
        update_wifi_status(
            &app,
            &status_lock,
            status("connecting", None, "周囲のDirectCord空間をスキャン中..."),
        );
        push_log(&app, &logs, "Wi-Fi Direct 周囲のオープン空間をスキャン開始...");

        let worker = wifi.clone();
        let (app2, logs2) = (app.clone(), logs.clone());
        let result = tokio::task::spawn_blocking(move || -> anyhow::Result<Outcome> {
            if let Some(msg) = worker.teardown() {
                push_log(&app2, &logs2, msg);
            }
            let rooms = directcord_wifidirect::scan_rooms()?;
            if let Some(room) = rooms.iter().find(|r| r.is_open) {
                push_log(
                    &app2,
                    &logs2,
                    format!("オープン空間 {} を検出 → Wi-Fi Direct (P2P) で接続を試行", room.ssid),
                );
                let p2p_error = match directcord_wifidirect::connect_p2p_host(P2P_CONNECT_TIMEOUT) {
                    Ok(link) => {
                        let outcome = Outcome::P2p {
                            peer_name: link.peer_name.clone(),
                            ip: link.remote_ip.clone(),
                        };
                        // Only keep the link if no newer connect/disconnect started meanwhile.
                        if worker.is_current(generation) {
                            worker.inner.lock().unwrap().p2p = Some(link);
                        }
                        return Ok(outcome);
                    }
                    Err(e) => format!("{e:#}"),
                };
                push_log(
                    &app2,
                    &logs2,
                    format!("P2P接続に失敗 ({p2p_error}) → 互換モード (Legacy AP) で接続します"),
                );
                let previous = worker.join_legacy(&room.ssid)?;
                return Ok(Outcome::Legacy {
                    ssid: room.ssid.clone(),
                    previous,
                    p2p_error: Some(p2p_error),
                });
            }
            let host = WiFiDirectHost::start_open(&tag)?;
            let outcome = Outcome::Hosting {
                found: rooms.len(),
                ssid: host.info.ssid.clone(),
                status: host.info.status.clone(),
            };
            if worker.is_current(generation) {
                worker.inner.lock().unwrap().host = Some(host);
            }
            Ok(outcome)
        })
        .await;

        if !wifi.is_current(generation) {
            return;
        }

        match result {
            Ok(Ok(Outcome::Hosting { found, ssid, status: st })) => {
                push_log(
                    &app,
                    &logs,
                    format!("周囲スキャン結果: {found}件 → 新規ホスト起動: {ssid} (Status: {st})"),
                );
                update_wifi_status(
                    &app,
                    &status_lock,
                    status(
                        "hosting",
                        Some(ssid),
                        format!("オープン空間ホスト稼働中 ({st}) — 通常のWi-Fiはそのまま使えます"),
                    ),
                );
            }
            Ok(Ok(Outcome::P2p { peer_name, ip })) => {
                push_log(
                    &app,
                    &logs,
                    format!("Wi-Fi Direct (P2P) で {peer_name} ({ip}) に接続しました"),
                );
                update_wifi_status(
                    &app,
                    &status_lock,
                    status(
                        "joined",
                        Some(format!("P2P: {peer_name}")),
                        "Wi-Fi Direct (P2P) で接続中 — 通常のWi-Fiも維持されています",
                    ),
                );
                spawn_gateway_retry(app.clone(), node.clone(), logs.clone(), ip);
                spawn_p2p_monitor(app, node, wifi, status_lock, logs, generation);
            }
            Ok(Ok(Outcome::Legacy {
                ssid,
                previous,
                p2p_error: _,
            })) => {
                let detail = match &previous {
                    Some(p) => format!("互換モードで接続中 — 終了時に元のWi-Fi「{p}」へ自動復帰します"),
                    None => "互換モードで接続中（パスワード不要）".to_string(),
                };
                push_log(&app, &logs, format!("既存オープン空間 ({ssid}) へ互換モードで接続"));
                update_wifi_status(&app, &status_lock, status("joined", Some(ssid), detail));
                spawn_gateway_retry(app, node, logs, DEFAULT_GO_IP.to_string());
            }
            Ok(Err(e)) => {
                push_log(&app, &logs, format!("Wi-Fi Direct エラー: {e:#}"));
                update_wifi_status(
                    &app,
                    &status_lock,
                    status("error", None, format!("Wi-Fi Direct 待機エラー: {e}")),
                );
            }
            Err(e) => {
                push_log(&app, &logs, format!("内部タスクエラー: {e}"));
                update_wifi_status(
                    &app,
                    &status_lock,
                    status("error", None, format!("内部タスクエラー: {e}")),
                );
            }
        }
    });
}

/// Manually join a specific room (legacy AP; the previous Wi-Fi is restored on leave/exit).
pub async fn join_room_manually(
    app: AppHandle,
    node: P2pNode,
    wifi: WifiManager,
    status_lock: Arc<Mutex<WifiStatusDto>>,
    logs: Logs,
    ssid: String,
) -> Result<(), String> {
    wifi.bump_generation();
    push_log(&app, &logs, format!("選択した空間 ({ssid}) へ接続中..."));
    let worker = wifi.clone();
    let ssid_clone = ssid.clone();
    let previous = tokio::task::spawn_blocking(move || {
        let _ = worker.teardown();
        worker.join_legacy(&ssid_clone)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    let detail = match previous {
        Some(p) => format!("接続済み — 切断・終了時に元のWi-Fi「{p}」へ自動復帰します"),
        None => "オープン空間へ接続済み".to_string(),
    };
    update_wifi_status(&app, &status_lock, status("joined", Some(ssid), detail));
    spawn_gateway_retry(app, node, logs, DEFAULT_GO_IP.to_string());
    Ok(())
}

/// Leave Wi-Fi Direct entirely (stop hosting / disconnect) and restore the previous Wi-Fi.
pub async fn disconnect(
    app: AppHandle,
    wifi: WifiManager,
    status_lock: Arc<Mutex<WifiStatusDto>>,
    logs: Logs,
) -> Result<(), String> {
    wifi.bump_generation();
    let worker = wifi.clone();
    let msg = tokio::task::spawn_blocking(move || worker.teardown())
        .await
        .map_err(|e| e.to_string())?;
    if let Some(msg) = msg {
        push_log(&app, &logs, msg);
    }
    push_log(&app, &logs, "Wi-Fi Direct を切断しました");
    update_wifi_status(
        &app,
        &status_lock,
        status("idle", None, "Wi-Fi Direct 未接続（再接続ボタンで自動接続）"),
    );
    Ok(())
}
