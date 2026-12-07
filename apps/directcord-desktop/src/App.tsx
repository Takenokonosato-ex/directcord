import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Hash,
  MessageSquare,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Settings,
  Users,
  Wifi,
  WifiOff,
  X,
  Link as LinkIcon,
  Check,
  Terminal,
} from "lucide-react";
import type {
  ActiveView,
  AppEventDto,
  GroupDto,
  InitialStateDto,
  LogEntryDto,
  MessageDto,
  PeerDto,
  RoomDto,
  WifiStatusDto,
} from "./types";

const AVATAR_COLORS = [
  "#5865f2",
  "#23a55a",
  "#f0b232",
  "#eb459e",
  "#00a8fc",
  "#f23f43",
  "#9b59b6",
  "#1abc9c",
];

function avatarColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
}

function formatLogTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function viewKey(view: ActiveView): string {
  if (view.kind === "broadcast") return "broadcast";
  if (view.kind === "group") return `group:${view.group_id}`;
  return `direct:${view.peer_id}`;
}

function messageViewKey(msg: MessageDto, selfPeerId: string): string {
  if (msg.scope.kind === "broadcast") return "broadcast";
  if (msg.scope.kind === "group") return `group:${msg.scope.group_id}`;
  const other = msg.sender_id === selfPeerId ? msg.scope.peer_id : msg.sender_id;
  return `direct:${other}`;
}

export default function App() {
  const [selfPeerId, setSelfPeerId] = useState("");
  const [selfShortId, setSelfShortId] = useState("--------");
  const [displayName, setDisplayName] = useState("User");
  const [listenAddr, setListenAddr] = useState("");
  const [wifiStatus, setWifiStatus] = useState<WifiStatusDto>({
    state: "connecting",
    ssid: null,
    detail: "Wi-Fi Direct 初期化中...",
  });
  const [peers, setPeers] = useState<PeerDto[]>([]);
  const [groups, setGroups] = useState<GroupDto[]>([]);
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [logs, setLogs] = useState<LogEntryDto[]>([]);
  const [nearbyRooms, setNearbyRooms] = useState<RoomDto[]>([]);
  const [scanningRooms, setScanningRooms] = useState(false);

  const [activeView, setActiveView] = useState<ActiveView>({ kind: "broadcast" });
  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({});
  const [typingUsers, setTypingUsers] = useState<Record<string, string>>({});

  const [draft, setDraft] = useState("");
  const [showGroupModal, setShowGroupModal] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);

  const [showNameModal, setShowNameModal] = useState(false);
  const [nameDraft, setNameDraft] = useState("");

  const [showManualModal, setShowManualModal] = useState(false);
  const [manualAddr, setManualAddr] = useState("192.168.137.1:45679");

  const [showDiagPanel, setShowDiagPanel] = useState(false);
  const [statusToast, setStatusToast] = useState<string | null>(null);

  const activeViewRef = useRef<ActiveView>(activeView);
  const selfPeerIdRef = useRef<string>(selfPeerId);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const logBottomRef = useRef<HTMLDivElement | null>(null);
  const typingTimerRef = useRef<number | null>(null);

  useEffect(() => {
    activeViewRef.current = activeView;
    const key = viewKey(activeView);
    setUnreadCounts((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, [activeView]);

  useEffect(() => {
    selfPeerIdRef.current = selfPeerId;
  }, [selfPeerId]);

  const showToast = (text: string) => {
    setStatusToast(text);
    window.setTimeout(() => setStatusToast(null), 3500);
  };

  useEffect(() => {
    let unlisten: (() => void) | null = null;

    invoke<InitialStateDto>("get_initial_state")
      .then((state) => {
        setSelfPeerId(state.self_peer_id);
        setSelfShortId(state.self_short_id);
        setDisplayName(state.display_name);
        setNameDraft(state.display_name);
        setListenAddr(state.listen_addr);
        setWifiStatus(state.wifi_status);
        setPeers(state.peers);
        setGroups(state.groups);
        setMessages(state.messages);
        setLogs(state.logs);
      })
      .catch((err) => {
        showToast(`初期化エラー: ${String(err)}`);
      });

    listen<AppEventDto>("directcord://event", (event) => {
      const payload = event.payload;
      switch (payload.type) {
        case "wifi_status":
          setWifiStatus(payload.status);
          break;
        case "peer_connected":
          setPeers((prev) => {
            const exists = prev.some((p) => p.peer_id === payload.peer.peer_id);
            if (exists) {
              return prev.map((p) =>
                p.peer_id === payload.peer.peer_id ? payload.peer : p
              );
            }
            return [...prev, payload.peer];
          });
          break;
        case "peer_disconnected":
          setPeers((prev) => prev.filter((p) => p.peer_id !== payload.peer_id));
          break;
        case "group_created":
          setGroups((prev) => {
            if (prev.some((g) => g.id === payload.group.id)) return prev;
            return [...prev, payload.group];
          });
          break;
        case "message": {
          const msg = payload.message;
          setMessages((prev) => {
            if (prev.some((m) => m.id === msg.id)) return prev;
            return [...prev, msg];
          });
          const key = messageViewKey(msg, selfPeerIdRef.current);
          const curKey = viewKey(activeViewRef.current);
          if (key !== curKey && msg.sender_id !== selfPeerIdRef.current) {
            setUnreadCounts((prev) => ({ ...prev, [key]: (prev[key] || 0) + 1 }));
          }
          break;
        }
        case "typing": {
          if (payload.is_typing) {
            setTypingUsers((prev) => ({
              ...prev,
              [payload.peer_id]: payload.display_name,
            }));
            window.setTimeout(() => {
              setTypingUsers((prev) => {
                const next = { ...prev };
                delete next[payload.peer_id];
                return next;
              });
            }, 3000);
          } else {
            setTypingUsers((prev) => {
              const next = { ...prev };
              delete next[payload.peer_id];
              return next;
            });
          }
          break;
        }
        case "log":
          setLogs((prev) => [...prev.slice(-199), payload.entry]);
          break;
      }
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const visibleMessages = useMemo(() => {
    const curKey = viewKey(activeView);
    return messages.filter((m) => messageViewKey(m, selfPeerId) === curKey);
  }, [messages, activeView, selfPeerId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [visibleMessages.length, activeView]);

  useEffect(() => {
    if (showDiagPanel) {
      logBottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [logs.length, showDiagPanel]);

  const activeHeader = useMemo(() => {
    if (activeView.kind === "broadcast") {
      return {
        title: "全体",
        subtitle: "アプリ起動中の全員にパスワード不要で届くブロードキャスト空間",
        icon: <Radio className="w-5 h-5 text-dc-green" />,
      };
    }
    if (activeView.kind === "group") {
      const g = groups.find((x) => x.id === activeView.group_id);
      return {
        title: g ? g.name : activeView.group_id,
        subtitle: g ? `グループチャット ・ メンバー ${g.members.length}人` : "グループ",
        icon: <Hash className="w-5 h-5 text-dc-muted" />,
      };
    }
    const p = peers.find((x) => x.peer_id === activeView.peer_id);
    return {
      title: p ? p.display_name : activeView.peer_id.slice(0, 8),
      subtitle: p ? `1対1 ダイレクトメッセージ ・ ${p.addr}` : "オフラインの相手",
      icon: <MessageSquare className="w-5 h-5 text-dc-blurple" />,
    };
  }, [activeView, groups, peers]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");

    try {
      let sent: MessageDto;
      if (activeView.kind === "broadcast") {
        sent = await invoke<MessageDto>("send_broadcast", { content: text });
      } else if (activeView.kind === "group") {
        sent = await invoke<MessageDto>("send_group", {
          groupId: activeView.group_id,
          content: text,
        });
      } else {
        sent = await invoke<MessageDto>("send_direct", {
          targetPeerId: activeView.peer_id,
          content: text,
        });
      }
      setMessages((prev) => (prev.some((m) => m.id === sent.id) ? prev : [...prev, sent]));
    } catch (err) {
      showToast(`送信エラー: ${String(err)}`);
    }
  };

  const handleDraftChange = (value: string) => {
    setDraft(value);
    if (typingTimerRef.current) {
      window.clearTimeout(typingTimerRef.current);
    }
    const scope =
      activeView.kind === "broadcast"
        ? { kind: "broadcast" }
        : activeView.kind === "group"
        ? { kind: "group", group_id: activeView.group_id }
        : { kind: "direct", peer_id: activeView.peer_id };

    invoke("send_typing", { scope, isTyping: true }).catch(() => {});
    typingTimerRef.current = window.setTimeout(() => {
      invoke("send_typing", { scope, isTyping: false }).catch(() => {});
    }, 2000);
  };

  const handleCreateGroup = async () => {
    const name = newGroupName.trim();
    if (!name) return;
    const members =
      selectedMembers.length > 0 ? selectedMembers : peers.map((p) => p.peer_id);
    try {
      const g = await invoke<GroupDto>("create_group", { name, members });
      setGroups((prev) => (prev.some((x) => x.id === g.id) ? prev : [...prev, g]));
      setActiveView({ kind: "group", group_id: g.id });
      setNewGroupName("");
      setSelectedMembers([]);
      setShowGroupModal(false);
    } catch (err) {
      showToast(`グループ作成エラー: ${String(err)}`);
    }
  };

  const handleSaveName = async () => {
    const clean = nameDraft.trim();
    if (!clean) return;
    try {
      await invoke("set_display_name", { name: clean });
      setDisplayName(clean);
      setShowNameModal(false);
      showToast(`表示名を「${clean}」に変更しました`);
    } catch (err) {
      showToast(`名前変更エラー: ${String(err)}`);
    }
  };

  const handleAutoReconnect = async () => {
    try {
      await invoke("auto_connect_wifi");
    } catch (err) {
      showToast(`再接続エラー: ${String(err)}`);
    }
  };

  const handleScanRooms = async () => {
    setScanningRooms(true);
    try {
      const rooms = await invoke<RoomDto[]>("scan_nearby_rooms");
      setNearbyRooms(rooms);
    } catch (err) {
      showToast(`スキャンエラー: ${String(err)}`);
    } finally {
      setScanningRooms(false);
    }
  };

  const handleJoinRoom = async (ssid: string) => {
    try {
      await invoke("join_open_room", { ssid });
      showToast(`${ssid} へ接続を開始しました`);
    } catch (err) {
      showToast(`接続エラー: ${String(err)}`);
    }
  };

  const handleManualConnect = async () => {
    const addr = manualAddr.trim();
    if (!addr) return;
    try {
      await invoke("connect_manual_addr", { addr });
      setShowManualModal(false);
      showToast(`${addr} へ接続しました`);
    } catch (err) {
      showToast(`接続エラー: ${String(err)}`);
    }
  };

  const dmPeers = useMemo(() => {
    const map = new Map<string, { peer_id: string; name: string; online: boolean }>();
    for (const p of peers) {
      map.set(p.peer_id, { peer_id: p.peer_id, name: p.display_name, online: true });
    }
    for (const m of messages) {
      if (m.scope.kind === "direct") {
        const other = m.sender_id === selfPeerId ? m.scope.peer_id : m.sender_id;
        if (!map.has(other)) {
          map.set(other, {
            peer_id: other,
            name: m.sender_id === other ? m.sender_name : other.slice(0, 8),
            online: false,
          });
        }
      }
    }
    return Array.from(map.values());
  }, [peers, messages, selfPeerId]);

  const typingList = Object.values(typingUsers);

  return (
    <div className="flex h-screen w-screen bg-dc-bg text-dc-text overflow-hidden font-sans">
      {/* 1. Leftmost Server / Mode Rail */}
      <div className="w-[72px] bg-dc-rail flex flex-col items-center py-3 gap-2.5 shrink-0 border-r border-black/20">
        <button
          onClick={() => setActiveView({ kind: "broadcast" })}
          title="DirectCord オープン空間（パスワード不要）"
          className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-all duration-150 ${
            activeView.kind === "broadcast"
              ? "bg-dc-blurple text-white rounded-2xl shadow-lg"
              : "bg-dc-bg text-dc-text hover:bg-dc-blurple hover:text-white rounded-3xl hover:rounded-2xl"
          }`}
        >
          <Radio className="w-6 h-6" />
        </button>

        <div className="w-8 h-[2px] bg-white/10 rounded-full" />

        <button
          onClick={() => setShowGroupModal(true)}
          title="グループチャットを作成"
          className="w-12 h-12 rounded-3xl hover:rounded-2xl bg-dc-bg text-dc-green hover:bg-dc-green hover:text-white flex items-center justify-center transition-all duration-150"
        >
          <Plus className="w-6 h-6" />
        </button>

        <button
          onClick={handleAutoReconnect}
          title="Wi-Fi Direct を再スキャン＆自動接続"
          className="w-12 h-12 rounded-3xl hover:rounded-2xl bg-dc-bg text-dc-muted hover:bg-dc-hover hover:text-white flex items-center justify-center transition-all duration-150"
        >
          <RefreshCw
            className={`w-5 h-5 ${wifiStatus.state === "connecting" ? "animate-spin text-dc-yellow" : ""}`}
          />
        </button>

        <div className="mt-auto flex flex-col gap-2.5 items-center">
          <button
            onClick={() => setShowDiagPanel((v) => !v)}
            title="接続ログ・周辺ルーム診断パネル"
            className={`w-12 h-12 rounded-3xl hover:rounded-2xl flex items-center justify-center transition-all duration-150 ${
              showDiagPanel
                ? "bg-dc-blurple text-white rounded-2xl"
                : "bg-dc-bg text-dc-muted hover:bg-dc-hover hover:text-white"
            }`}
          >
            <Terminal className="w-5 h-5" />
          </button>

          <button
            onClick={() => setShowManualModal(true)}
            title="手動IP接続（LAN / ループバックテスト用）"
            className="w-12 h-12 rounded-3xl hover:rounded-2xl bg-dc-bg text-dc-muted hover:bg-dc-hover hover:text-white flex items-center justify-center transition-all duration-150"
          >
            <LinkIcon className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* 2. Left Channel & DM Sidebar */}
      <div className="w-60 bg-dc-sidebar flex flex-col shrink-0">
        <div className="h-14 px-4 flex flex-col justify-center border-b border-black/25 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="font-bold text-[15px] text-white tracking-tight">DirectCord</span>
            <span
              className={`inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded font-medium ${
                wifiStatus.state === "hosting" || wifiStatus.state === "joined"
                  ? "bg-dc-green/20 text-dc-green"
                  : wifiStatus.state === "connecting"
                  ? "bg-dc-yellow/20 text-dc-yellow"
                  : "bg-dc-red/20 text-dc-red"
              }`}
            >
              {wifiStatus.state === "error" ? (
                <WifiOff className="w-3 h-3" />
              ) : (
                <Wifi className="w-3 h-3" />
              )}
              {wifiStatus.state === "hosting"
                ? "ホスト"
                : wifiStatus.state === "joined"
                ? "接続済"
                : wifiStatus.state === "connecting"
                ? "探索中"
                : "オフライン"}
            </span>
          </div>
          <div className="text-[11px] text-dc-muted truncate mt-0.5" title={wifiStatus.detail}>
            {wifiStatus.ssid ?? wifiStatus.detail}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-2 py-3 space-y-5">
          <div>
            <div className="flex items-center justify-between px-2 mb-1 text-[11px] font-semibold uppercase tracking-wider text-dc-muted">
              <span>チャンネル</span>
              <button
                onClick={() => setShowGroupModal(true)}
                className="hover:text-white transition-colors"
                title="グループを作成"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              onClick={() => setActiveView({ kind: "broadcast" })}
              className={`w-full flex items-center justify-between px-2 py-1.5 rounded-md text-sm transition-colors ${
                activeView.kind === "broadcast"
                  ? "bg-dc-active text-white font-medium"
                  : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
              }`}
            >
              <span className="flex items-center gap-2 truncate">
                <Radio className="w-4 h-4 text-dc-green shrink-0" />
                <span className="truncate">全体（全員ブロードキャスト）</span>
              </span>
              {unreadCounts["broadcast"] ? (
                <span className="bg-dc-red text-white text-[10px] font-bold px-1.5 rounded-full">
                  {unreadCounts["broadcast"]}
                </span>
              ) : null}
            </button>

            {groups.map((g) => {
              const isSelected = activeView.kind === "group" && activeView.group_id === g.id;
              const unread = unreadCounts[`group:${g.id}`] || 0;
              return (
                <button
                  key={g.id}
                  onClick={() => setActiveView({ kind: "group", group_id: g.id })}
                  className={`w-full flex items-center justify-between px-2 py-1.5 mt-0.5 rounded-md text-sm transition-colors ${
                    isSelected
                      ? "bg-dc-active text-white font-medium"
                      : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <Hash className="w-4 h-4 shrink-0 opacity-75" />
                    <span className="truncate">{g.name}</span>
                  </span>
                  {unread > 0 ? (
                    <span className="bg-dc-red text-white text-[10px] font-bold px-1.5 rounded-full">
                      {unread}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div>
            <div className="px-2 mb-1 text-[11px] font-semibold uppercase tracking-wider text-dc-muted">
              ダイレクトメッセージ (1対1)
            </div>
            {dmPeers.length === 0 ? (
              <div className="px-2 py-2 text-xs text-dc-muted/70">
                近くのPCが接続されるとここに表示されます
              </div>
            ) : (
              dmPeers.map((p) => {
                const isSelected =
                  activeView.kind === "direct" && activeView.peer_id === p.peer_id;
                const unread = unreadCounts[`direct:${p.peer_id}`] || 0;
                return (
                  <button
                    key={p.peer_id}
                    onClick={() => setActiveView({ kind: "direct", peer_id: p.peer_id })}
                    className={`w-full flex items-center justify-between px-2 py-1.5 mt-0.5 rounded-md text-sm transition-colors ${
                      isSelected
                        ? "bg-dc-active text-white font-medium"
                        : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <span className="relative shrink-0">
                        <span
                          className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold text-white"
                          style={{ backgroundColor: avatarColor(p.peer_id) }}
                        >
                          {p.name.slice(0, 1).toUpperCase()}
                        </span>
                        <span
                          className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-dc-sidebar ${
                            p.online ? "bg-dc-green" : "bg-dc-muted"
                          }`}
                        />
                      </span>
                      <span className="truncate">{p.name}</span>
                    </span>
                    {unread > 0 ? (
                      <span className="bg-dc-red text-white text-[10px] font-bold px-1.5 rounded-full">
                        {unread}
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="h-[56px] bg-dc-panel px-2.5 flex items-center justify-between border-t border-black/20">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="relative shrink-0">
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold text-white"
                style={{ backgroundColor: avatarColor(selfPeerId) }}
              >
                {displayName.slice(0, 1).toUpperCase()}
              </div>
              <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-dc-green border-2 border-dc-panel" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white truncate leading-tight">
                {displayName}
              </div>
              <div className="text-[11px] text-dc-muted font-mono leading-tight">
                #{selfShortId}
              </div>
            </div>
          </div>
          <button
            onClick={() => {
              setNameDraft(displayName);
              setShowNameModal(true);
            }}
            title="表示名を変更"
            className="p-1.5 rounded hover:bg-dc-hover text-dc-muted hover:text-white transition-colors"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* 3. Center Chat Area */}
      <div className="flex-1 flex flex-col min-w-0 bg-dc-bg">
        <div className="h-14 px-5 flex items-center justify-between border-b border-black/25 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {activeHeader.icon}
            <span className="font-bold text-white text-[15px] truncate">
              {activeHeader.title}
            </span>
            <span className="text-xs text-dc-muted hidden md:inline truncate border-l border-white/10 pl-2.5">
              {activeHeader.subtitle}
            </span>
          </div>
          <div className="text-xs text-dc-muted font-mono shrink-0">{listenAddr}</div>
        </div>

        {statusToast && (
          <div className="mx-4 mt-2 px-3 py-2 rounded bg-dc-blurple/90 text-white text-xs flex items-center justify-between">
            <span>{statusToast}</span>
            <button onClick={() => setStatusToast(null)}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-1 select-text">
          {visibleMessages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center text-dc-muted">
              <div className="w-16 h-16 rounded-full bg-dc-sidebar flex items-center justify-center mb-3">
                {activeHeader.icon}
              </div>
              <h2 className="text-xl font-bold text-white mb-1">
                {activeHeader.title} へようこそ
              </h2>
              <p className="text-sm max-w-md">
                {activeView.kind === "broadcast"
                  ? "近くのPCでDirectCordを起動すると、パスワード不要で自動接続して会話できます。"
                  : "ここからメッセージを送信して会話を始めましょう。"}
              </p>
            </div>
          ) : (
            visibleMessages.map((msg, idx) => {
              const prev = idx > 0 ? visibleMessages[idx - 1] : null;
              const compact =
                prev !== null &&
                prev.sender_id === msg.sender_id &&
                msg.timestamp_ms - prev.timestamp_ms < 5 * 60 * 1000;

              return (
                <div
                  key={msg.id}
                  className={`group flex gap-3.5 px-2 py-0.5 rounded hover:bg-black/10 ${
                    compact ? "" : "mt-3.5 pt-1"
                  }`}
                >
                  {compact ? (
                    <div className="w-10 shrink-0 text-[10px] text-dc-muted/0 group-hover:text-dc-muted text-right pt-1 font-mono">
                      {formatTime(msg.timestamp_ms)}
                    </div>
                  ) : (
                    <div
                      className="w-10 h-10 rounded-full shrink-0 flex items-center justify-center text-sm font-bold text-white mt-0.5"
                      style={{ backgroundColor: avatarColor(msg.sender_id) }}
                    >
                      {msg.sender_name.slice(0, 1).toUpperCase()}
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    {!compact && (
                      <div className="flex items-baseline gap-2">
                        <span className="font-semibold text-[15px] text-white">
                          {msg.sender_name}
                        </span>
                        {msg.sender_id === selfPeerId && (
                          <span className="text-[10px] px-1.5 py-0.2 rounded bg-dc-blurple/30 text-indigo-300 font-medium">
                            あなた
                          </span>
                        )}
                        <span className="text-[11px] text-dc-muted">
                          {formatTime(msg.timestamp_ms)}
                        </span>
                      </div>
                    )}
                    <div className="text-[15px] text-dc-text whitespace-pre-wrap break-words leading-relaxed">
                      {msg.content}
                    </div>
                  </div>
                </div>
              );
            })
          )}
          <div ref={bottomRef} />
        </div>

        {/* Collapsible Diagnostic Log & Nearby Rooms Drawer */}
        {showDiagPanel && (
          <div className="h-56 bg-dc-rail border-t border-white/10 flex flex-col shrink-0">
            <div className="px-4 py-1.5 bg-dc-panel flex items-center justify-between text-xs border-b border-black/30">
              <div className="flex items-center gap-2 font-semibold text-white">
                <Terminal className="w-3.5 h-3.5 text-dc-blurple" />
                <span>接続ログ・周辺ルーム診断</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleScanRooms}
                  disabled={scanningRooms}
                  className="px-2 py-0.5 rounded bg-dc-blurple hover:bg-dc-blurpleHover disabled:opacity-50 text-white text-[11px]"
                >
                  {scanningRooms ? "スキャン中..." : "周辺空間をスキャン"}
                </button>
                <button
                  onClick={() => setShowDiagPanel(false)}
                  className="text-dc-muted hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 flex min-h-0">
              {/* Logs */}
              <div className="flex-1 overflow-y-auto p-2.5 font-mono text-[11px] space-y-1 select-text border-r border-white/10">
                {logs.map((entry, idx) => (
                  <div key={idx} className="text-dc-text/90 break-all">
                    <span className="text-dc-muted mr-2">[{formatLogTime(entry.timestamp_ms)}]</span>
                    <span>{entry.message}</span>
                  </div>
                ))}
                <div ref={logBottomRef} />
              </div>

              {/* Nearby Rooms */}
              <div className="w-60 overflow-y-auto p-2.5 space-y-1.5">
                <div className="text-[11px] font-semibold text-dc-muted">
                  検出された周辺空間 ({nearbyRooms.length})
                </div>
                {nearbyRooms.length === 0 ? (
                  <div className="text-[11px] text-dc-muted/70">
                    「周辺空間をスキャン」を押すと周囲のホスト一覧が表示されます
                  </div>
                ) : (
                  nearbyRooms.map((r) => (
                    <div
                      key={r.ssid}
                      className="p-2 rounded bg-dc-sidebar flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-white truncate">{r.room_name}</div>
                        <div className="text-[10px] text-dc-muted font-mono truncate">{r.ssid}</div>
                      </div>
                      {r.is_open && (
                        <button
                          onClick={() => handleJoinRoom(r.ssid)}
                          className="px-2 py-1 rounded bg-dc-green hover:opacity-90 text-white text-[11px] shrink-0"
                        >
                          参加
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        <div className="h-5 px-5 text-xs text-dc-muted flex items-center">
          {typingList.length > 0 && (
            <span>
              <strong className="text-dc-text">{typingList.join(", ")}</strong> が入力中...
            </span>
          )}
        </div>

        <div className="px-4 pb-5 pt-1 shrink-0">
          <div className="bg-dc-input rounded-lg flex items-end px-3 py-2 gap-2">
            <textarea
              rows={1}
              value={draft}
              onChange={(e) => handleDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder={`${activeHeader.title} にメッセージを送信... (Enterで送信 / Shift+Enterで改行)`}
              className="flex-1 bg-transparent text-dc-text placeholder-dc-muted text-[15px] resize-none outline-none max-h-36 py-1"
            />
            <button
              onClick={handleSend}
              disabled={!draft.trim()}
              className="p-2 rounded-md bg-dc-blurple hover:bg-dc-blurpleHover disabled:opacity-40 text-white transition-colors shrink-0"
              title="送信"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* 4. Right Online Members Sidebar */}
      <div className="w-56 bg-dc-sidebar border-l border-black/20 flex flex-col shrink-0 hidden sm:flex">
        <div className="h-14 px-4 flex items-center gap-2 border-b border-black/25 text-xs font-semibold uppercase tracking-wider text-dc-muted">
          <Users className="w-4 h-4" />
          <span>オンライン — {peers.length + 1}</span>
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-1">
          <div className="flex items-center gap-2.5 px-2 py-1.5 rounded-md">
            <div className="relative shrink-0">
              <div
                className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold text-white"
                style={{ backgroundColor: avatarColor(selfPeerId) }}
              >
                {displayName.slice(0, 1).toUpperCase()}
              </div>
              <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-dc-green border-2 border-dc-sidebar" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-medium text-white truncate">
                {displayName} (自分)
              </div>
              <div className="text-[11px] text-dc-muted font-mono">#{selfShortId}</div>
            </div>
          </div>

          {peers.map((p) => (
            <button
              key={p.peer_id}
              onClick={() => setActiveView({ kind: "direct", peer_id: p.peer_id })}
              title="クリックして1対1 DMを開く"
              className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md hover:bg-dc-hover transition-colors text-left"
            >
              <div className="relative shrink-0">
                <div
                  className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold text-white"
                  style={{ backgroundColor: avatarColor(p.peer_id) }}
                >
                  {p.display_name.slice(0, 1).toUpperCase()}
                </div>
                <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-dc-green border-2 border-dc-sidebar" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-dc-text truncate">
                  {p.display_name}
                </div>
                <div className="text-[11px] text-dc-muted font-mono">#{p.short_id}</div>
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* Modal: Create Group */}
      {showGroupModal && (
        <div className="fixed inset-0 bg-black/65 flex items-center justify-center z-50">
          <div className="bg-dc-bg w-full max-w-md rounded-xl shadow-2xl border border-white/10 p-5">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-bold text-white">グループチャットを作成</h3>
              <button
                onClick={() => setShowGroupModal(false)}
                className="text-dc-muted hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <label className="block text-xs font-semibold uppercase text-dc-muted mb-1.5">
              グループ名
            </label>
            <input
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              placeholder="例: 開発チーム / ゲーム雑談"
              className="w-full px-3 py-2 rounded-md bg-dc-rail text-white text-sm outline-none focus:ring-2 focus:ring-dc-blurple mb-4"
            />
            <label className="block text-xs font-semibold uppercase text-dc-muted mb-1.5">
              招待メンバー（未選択なら接続中の全員）
            </label>
            <div className="max-h-36 overflow-y-auto space-y-1 mb-5">
              {peers.length === 0 ? (
                <div className="text-xs text-dc-muted">現在接続中の他PCはありません</div>
              ) : (
                peers.map((p) => {
                  const checked = selectedMembers.includes(p.peer_id);
                  return (
                    <button
                      key={p.peer_id}
                      onClick={() =>
                        setSelectedMembers((prev) =>
                          checked
                            ? prev.filter((id) => id !== p.peer_id)
                            : [...prev, p.peer_id]
                        )
                      }
                      className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded text-sm ${
                        checked
                          ? "bg-dc-blurple/25 text-white"
                          : "bg-dc-sidebar text-dc-text hover:bg-dc-hover"
                      }`}
                    >
                      <span>
                        {p.display_name}{" "}
                        <span className="text-xs text-dc-muted font-mono">#{p.short_id}</span>
                      </span>
                      {checked && <Check className="w-4 h-4 text-dc-blurple" />}
                    </button>
                  );
                })
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowGroupModal(false)}
                className="px-4 py-2 rounded-md text-sm text-dc-muted hover:text-white"
              >
                キャンセル
              </button>
              <button
                onClick={handleCreateGroup}
                disabled={!newGroupName.trim()}
                className="px-4 py-2 rounded-md text-sm font-medium bg-dc-blurple hover:bg-dc-blurpleHover disabled:opacity-40 text-white"
              >
                作成
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Display Name */}
      {showNameModal && (
        <div className="fixed inset-0 bg-black/65 flex items-center justify-center z-50">
          <div className="bg-dc-bg w-full max-w-sm rounded-xl shadow-2xl border border-white/10 p-5">
            <h3 className="text-lg font-bold text-white mb-3">表示名の変更</h3>
            <input
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveName();
              }}
              className="w-full px-3 py-2 rounded-md bg-dc-rail text-white text-sm outline-none focus:ring-2 focus:ring-dc-blurple mb-4"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowNameModal(false)}
                className="px-4 py-2 rounded-md text-sm text-dc-muted hover:text-white"
              >
                キャンセル
              </button>
              <button
                onClick={handleSaveName}
                className="px-4 py-2 rounded-md text-sm font-medium bg-dc-blurple hover:bg-dc-blurpleHover text-white"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Manual IP Connect */}
      {showManualModal && (
        <div className="fixed inset-0 bg-black/65 flex items-center justify-center z-50">
          <div className="bg-dc-bg w-full max-w-sm rounded-xl shadow-2xl border border-white/10 p-5">
            <h3 className="text-lg font-bold text-white mb-2">手動IP接続</h3>
            <p className="text-xs text-dc-muted mb-3">
              通常はWi-Fi Directで自動接続されます。UDPが遮断される環境やローカルテスト時のみ使用します。
            </p>
            <input
              value={manualAddr}
              onChange={(e) => setManualAddr(e.target.value)}
              placeholder="192.168.137.1:45679"
              className="w-full px-3 py-2 rounded-md bg-dc-rail text-white font-mono text-sm outline-none focus:ring-2 focus:ring-dc-blurple mb-4"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowManualModal(false)}
                className="px-4 py-2 rounded-md text-sm text-dc-muted hover:text-white"
              >
                閉じる
              </button>
              <button
                onClick={handleManualConnect}
                className="px-4 py-2 rounded-md text-sm font-medium bg-dc-blurple hover:bg-dc-blurpleHover text-white"
              >
                接続
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
