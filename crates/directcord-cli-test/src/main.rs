use anyhow::Result;
use clap::{Parser, Subcommand};
use directcord_net::{NodeConfig, NodeEvent, P2pNode, DEFAULT_DISCOVERY_PORT, DEFAULT_QUIC_PORT};
use directcord_protocol::{ChatScope, Identity};
use directcord_wifidirect::{AutoConnectOutcome, WiFiDirectHost};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(name = "directcord-test", about = "DirectCord Wi-Fi Direct + QUIC 疎通テストCLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// パスワード不要で自動スキャン→参加（周囲に無ければ自動でホスト起動）
    Auto {
        #[arg(long, default_value = "User")]
        name: String,
        #[arg(long, default_value_t = DEFAULT_QUIC_PORT)]
        port: u16,
    },
    /// ルームホストとして起動（Wi-Fi Direct Legacy AP + QUICノード）
    Host {
        #[arg(long, default_value = "Host")]
        name: String,
        #[arg(long, default_value = "TestRoom")]
        room: String,
        #[arg(long)]
        pass: Option<String>,
        #[arg(long, default_value_t = DEFAULT_QUIC_PORT)]
        port: u16,
        #[arg(long)]
        no_wifi_direct: bool,
    },
    /// 周囲の DirectCord Wi-Fi Direct ルームをスキャン
    Scan {
        #[arg(long)]
        all: bool,
    },
    /// 既存のルームへ参加
    Join {
        #[arg(long, default_value = "Guest")]
        name: String,
        #[arg(long)]
        ssid: Option<String>,
        #[arg(long)]
        pass: Option<String>,
        #[arg(long, default_value_t = DEFAULT_QUIC_PORT)]
        port: u16,
        #[arg(long)]
        connect: Option<SocketAddr>,
        #[arg(long)]
        no_wifi_direct: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn")),
        )
        .init();

    let cli = Cli::parse();

    match cli.command {
        Commands::Auto { name, port } => {
            let identity = Identity::generate();
            println!("周囲のオープン空間を検索中（パスワード不要）...");
            let _host_guard = match directcord_wifidirect::auto_join_or_host(&identity.peer_id().short())? {
                AutoConnectOutcome::Joined { ssid } => {
                    println!("既存のオープン空間 ({ssid}) へ自動接続しました。IP割り当て待機中...");
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    None
                }
                AutoConnectOutcome::Hosting(host) => {
                    println!("周囲にホストが無かったため、オープン空間 ({}) を自動開設しました", host.info.ssid);
                    Some(host)
                }
            };

            let config = NodeConfig {
                bind_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)),
                discovery_port: DEFAULT_DISCOVERY_PORT,
                display_name: name,
                enable_discovery: true,
            };
            let node = P2pNode::start(identity, config).await?;
            run_interactive(node, None).await?;
        }
        Commands::Scan { all } => {
            println!("周囲の Wi-Fi をアクティブスキャン中 (約2.5秒)...");
            if all {
                let ssids = directcord_wifidirect::scan_all_ssids()?;
                println!("検出された全SSID ({}件):", ssids.len());
                for s in ssids {
                    println!("  - {s}");
                }
            } else {
                let rooms = directcord_wifidirect::scan_rooms()?;
                if rooms.is_empty() {
                    println!("DirectCordルーム (DIRECT-DC-*) が見つかりませんでした。");
                    println!("ヒント: `directcord-test.exe scan --all` で周囲のSSID一覧を確認できます。");
                } else {
                    for r in rooms {
                        let kind = if r.is_open { "オープン/パス不要" } else { "カスタム" };
                        println!("  - ルーム名: {} (SSID: {}, {})", r.room_name, r.ssid, kind);
                    }
                }
            }
        }
        Commands::Host {
            name,
            room,
            pass,
            port,
            no_wifi_direct,
        } => {
            let _wifi_guard = if !no_wifi_direct {
                let host = WiFiDirectHost::start(&room, pass)?;
                println!("=== Wi-Fi Direct ルーム起動 ===");
                println!("  Status    : {}", host.info.status);
                println!("  SSID      : {}", host.info.ssid);
                println!("  Passphrase: {}", host.info.passphrase);
                println!("===============================");
                Some(host)
            } else {
                println!("[ローカル/LANモード] Wi-Fi Direct起動をスキップしました");
                None
            };

            let config = NodeConfig {
                bind_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)),
                discovery_port: DEFAULT_DISCOVERY_PORT,
                display_name: name,
                enable_discovery: true,
            };
            let node = P2pNode::start(Identity::generate(), config).await?;
            run_interactive(node, None).await?;
        }
        Commands::Join {
            name,
            ssid,
            pass,
            port,
            connect,
            no_wifi_direct,
        } => {
            if !no_wifi_direct {
                let ssid = ssid.ok_or_else(|| {
                    anyhow::anyhow!("--ssid を指定してください（ローカルテストなら --no-wifi-direct）")
                })?;
                if ssid.starts_with(directcord_wifidirect::OPEN_SSID_PREFIX) && pass.is_none() {
                    println!("オープン空間 ({ssid}) へパスワード不要で接続中...");
                    directcord_wifidirect::connect_open_room(&ssid)?;
                } else {
                    let pass = pass.ok_or_else(|| {
                        anyhow::anyhow!("--pass を指定してください（ホスト画面に表示されたPassphrase）")
                    })?;
                    println!("Wi-Fi Direct AP ({ssid}) へ接続中...");
                    directcord_wifidirect::connect_room(&ssid, &pass)?;
                }
                println!("接続コマンドを送信しました。IP割り当てを待機中 (4秒)...");
                tokio::time::sleep(Duration::from_secs(4)).await;
            }

            let config = NodeConfig {
                bind_addr: SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)),
                discovery_port: DEFAULT_DISCOVERY_PORT,
                display_name: name,
                enable_discovery: connect.is_none(),
            };
            let node = P2pNode::start(Identity::generate(), config).await?;
            run_interactive(node, connect).await?;
        }
    }

    Ok(())
}

async fn run_interactive(node: P2pNode, initial_connect: Option<SocketAddr>) -> Result<()> {
    println!(
        "DirectCord ノード起動完了: {} [ID: {}] (Listen: {})",
        node.display_name().await,
        node.peer_id(),
        node.local_addr()
    );
    print_help();

    if let Some(addr) = initial_connect {
        println!("{addr} へ接続中...");
        if let Err(e) = node.connect_peer(addr).await {
            println!("接続エラー: {e}");
        }
    }

    let mut rx = node.subscribe();
    let event_task = tokio::spawn(async move {
        loop {
            let ev = match rx.recv().await {
                Ok(ev) => ev,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            };
            match ev {
                NodeEvent::PeerConnected(p) => {
                    println!(
                        "\n[参加] {} [ID: {}] ({}) が接続しました",
                        p.display_name, p.peer_id, p.addr
                    );
                }
                NodeEvent::PeerDisconnected(pid) => {
                    println!("\n[離脱] ID: {} が切断されました", pid);
                }
                NodeEvent::GroupCreated(g) => {
                    println!(
                        "\n[グループ作成] #{} [ID: {}] (メンバー数: {})",
                        g.name,
                        g.id,
                        g.members.len()
                    );
                }
                NodeEvent::MessageReceived(msg) => match msg.scope {
                    ChatScope::Broadcast => {
                        println!("\n[#全体] {} ({}): {}", msg.sender_name, msg.sender, msg.content);
                    }
                    ChatScope::Group { group_id } => {
                        println!(
                            "\n[グループ:{group_id}] {} ({}): {}",
                            msg.sender_name, msg.sender, msg.content
                        );
                    }
                    ChatScope::Direct { .. } => {
                        println!(
                            "\n[DM from {} ({})]: {}",
                            msg.sender_name, msg.sender, msg.content
                        );
                    }
                },
                NodeEvent::Typing {
                    display_name,
                    is_typing,
                    ..
                } => {
                    if is_typing {
                        println!("\n... {display_name} が入力中 ...");
                    }
                }
                _ => {}
            }
        }
    });

    let stdin = BufReader::new(tokio::io::stdin());
    let mut lines = stdin.lines();

    while let Ok(Some(line)) = lines.next_line().await {
        let input = line.trim();
        if input.is_empty() {
            continue;
        }

        if input == "/quit" || input == "/exit" {
            break;
        } else if input == "/help" {
            print_help();
        } else if input == "/peers" {
            let peers = node.list_peers().await;
            if peers.is_empty() {
                println!("接続中のピアはいません。");
            } else {
                println!("--- 接続中のピア ({}) ---", peers.len());
                for p in peers {
                    println!("  {} [ID: {}] ({})", p.display_name, p.peer_id, p.addr);
                }
            }
        } else if input == "/groups" {
            let groups = node.list_groups().await;
            if groups.is_empty() {
                println!("グループはまだありません。");
            } else {
                for g in groups {
                    println!("  #{} [ID: {}] (メンバー数: {})", g.name, g.id, g.members.len());
                }
            }
        } else if let Some(rest) = input.strip_prefix("/connect ") {
            match rest.trim().parse::<SocketAddr>() {
                Ok(addr) => {
                    if let Err(e) = node.connect_peer(addr).await {
                        println!("接続エラー: {e}");
                    }
                }
                Err(_) => println!("形式エラー: /connect <IP:Port> 例: /connect 192.168.137.1:45679"),
            }
        } else if let Some(rest) = input.strip_prefix("/dm ") {
            if let Some((prefix, text)) = rest.split_once(' ') {
                if let Some(peer) = node.find_peer_by_prefix(prefix).await {
                    match node.send_direct(peer.peer_id, text).await {
                        Ok(_) => println!("[DM to {}]: {}", peer.display_name, text),
                        Err(e) => println!("DM送信エラー: {e}"),
                    }
                } else {
                    println!("ID '{prefix}' に一致するピアが見つかりません（/peers で確認してください）");
                }
            } else {
                println!("使い方: /dm <peer_id先頭> <メッセージ>");
            }
        } else if let Some(rest) = input.strip_prefix("/group create ") {
            let name = rest.trim();
            if name.is_empty() {
                println!("使い方: /group create <グループ名>");
            } else {
                let members = node
                    .list_peers()
                    .await
                    .into_iter()
                    .map(|p| p.peer_id)
                    .collect();
                match node.create_group(name, members).await {
                    Ok(g) => println!("グループ作成完了: #{} [ID: {}]", g.name, g.id),
                    Err(e) => println!("グループ作成エラー: {e}"),
                }
            }
        } else if let Some(rest) = input.strip_prefix("/group send ") {
            if let Some((gid, text)) = rest.split_once(' ') {
                match node.send_group(gid, text).await {
                    Ok(_) => println!("[グループ:{gid}] (自分): {text}"),
                    Err(e) => println!("グループ送信エラー: {e}"),
                }
            } else {
                println!("使い方: /group send <group_id> <メッセージ>");
            }
        } else {
            match node.send_broadcast(input).await {
                Ok(_) => println!("[#全体] (自分): {input}"),
                Err(e) => println!("送信エラー: {e}"),
            }
        }
    }

    node.shutdown();
    event_task.abort();
    Ok(())
}

fn print_help() {
    println!("コマンド一覧:");
    println!("  <テキスト>                 : 全体ブロードキャスト (#全体)");
    println!("  /peers                     : 接続中のピア一覧");
    println!("  /dm <ID先頭> <テキスト>    : 1対1 DM送信");
    println!("  /group create <名前>       : 接続中メンバーでグループ作成");
    println!("  /group send <GID> <テキスト>: グループチャット送信");
    println!("  /groups                    : グループ一覧");
    println!("  /connect <IP:Port>         : 手動ピア接続");
    println!("  /quit                      : 終了");
}
