import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  Hash,
  HeadphoneOff,
  Headphones,
  Link as LinkIcon,
  MessageSquare,
  Mic,
  MicOff,
  Paperclip,
  Phone,
  PhoneOff,
  Plus,
  Radio,
  RefreshCw,
  Reply,
  Search,
  Send,
  Settings,
  Terminal,
  Upload,
  Users,
  Volume2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  DEFAULT_SETTINGS,
  type ActiveView,
  type AppEventDto,
  type GroupDto,
  type InitialStateDto,
  type LogEntryDto,
  type MessageDto,
  type PeerDto,
  type ReactionsMap,
  type RoomDto,
  type ScopeDto,
  type UserSettings,
  type WifiStatusDto,
} from "./types";
import { playNotificationChime, VoiceEngine } from "./utils/audio";
import { MarkdownText } from "./components/MarkdownText";
import { AttachmentView } from "./components/AttachmentView";
import { SettingsModal } from "./components/SettingsModal";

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

const QUICK_EMOJIS = ["👍", "❤️", "😂", "🔥", "👀"];
const SETTINGS_KEY = "directcord_settings_v1";

function loadSettings(): UserSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    }
  } catch {
    // ignore
  }
  return DEFAULT_SETTINGS;
}

function avatarColor(id: string, custom?: string | null): string {
  if (custom) return custom;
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

function viewToScope(view: ActiveView): ScopeDto {
  if (view.kind === "broadcast") return { kind: "broadcast" };
  if (view.kind === "group") return { kind: "group", group_id: view.group_id };
  return { kind: "direct", peer_id: view.peer_id };
}

function messageViewKey(msg: MessageDto, selfPeerId: string): string {
  if (msg.scope.kind === "broadcast") return "broadcast";
  if (msg.scope.kind === "group") return `group:${msg.scope.group_id}`;
  const other = msg.sender_id === selfPeerId ? msg.scope.peer_id : msg.sender_id;
  return `direct:${other}`;
}

function dmVoiceChannelId(a: string, b: string): string {
  const sorted = [a, b].sort();
  return `dm-call:${sorted[0].slice(0, 8)}-${sorted[1].slice(0, 8)}`;
}

async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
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
  const [reactions, setReactions] = useState<ReactionsMap>({});
  const [logs, setLogs] = useState<LogEntryDto[]>([]);
  const [nearbyRooms, setNearbyRooms] = useState<RoomDto[]>([]);
  const [scanningRooms, setScanningRooms] = useState(false);

  const [settings, setSettings] = useState<UserSettings>(loadSettings);
  const [activeView, setActiveView] = useState<ActiveView>({ kind: "broadcast" });
  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({});
  const [typingUsers, setTypingUsers] = useState<Record<string, string>>({});
  const [searchQuery, setSearchQuery] = useState("");

  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<MessageDto | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null);

  // Voice state
  const [voiceChannel, setVoiceChannel] = useState<string | null>(null);
  const [voicePeers, setVoicePeers] = useState<
    Record<string, { display_name: string; channel_id: string }>
  >({});
  const [micMuted, setMicMuted] = useState(false);
  const [speakerDeafened, setSpeakerDeafened] = useState(false);
  const [selfSpeaking, setSelfSpeaking] = useState(false);

  // Modals & Drawers
  const [showGroupModal, setShowGroupModal] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showManualModal, setShowManualModal] = useState(false);
  const [manualAddr, setManualAddr] = useState("192.168.137.1:45679");
  const [showDiagPanel, setShowDiagPanel] = useState(false);
  const [statusToast, setStatusToast] = useState<string | null>(null);

  const activeViewRef = useRef<ActiveView>(activeView);
  const selfPeerIdRef = useRef<string>(selfPeerId);
  const settingsRef = useRef<UserSettings>(settings);
  const voiceEngineRef = useRef<VoiceEngine | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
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
    setReplyTo(null);
  }, [activeView]);

  useEffect(() => {
    selfPeerIdRef.current = selfPeerId;
  }, [selfPeerId]);

  useEffect(() => {
    settingsRef.current = settings;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore
    }
    voiceEngineRef.current?.setVolume(settings.outputVolume);
  }, [settings]);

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
        setListenAddr(state.listen_addr);
        setWifiStatus(state.wifi_status);
        setPeers(state.peers);
        setGroups(state.groups);
        setMessages(state.messages);
        setReactions(state.reactions || {});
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
          setVoicePeers((prev) => {
            const next = { ...prev };
            delete next[payload.peer_id];
            return next;
          });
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
          if (msg.sender_id !== selfPeerIdRef.current) {
            if (key !== curKey) {
              setUnreadCounts((prev) => ({ ...prev, [key]: (prev[key] || 0) + 1 }));
            }
            if (settingsRef.current.notificationSound && (key !== curKey || !document.hasFocus())) {
              playNotificationChime();
            }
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
        case "reaction": {
          setReactions((prev) => {
            const msgMap = { ...(prev[payload.message_id] || {}) };
            const list = new Set(msgMap[payload.emoji] || []);
            if (payload.added) {
              list.add(payload.peer_id);
            } else {
              list.delete(payload.peer_id);
            }
            if (list.size === 0) {
              delete msgMap[payload.emoji];
            } else {
              msgMap[payload.emoji] = Array.from(list);
            }
            return { ...prev, [payload.message_id]: msgMap };
          });
          break;
        }
        case "voice_state": {
          setVoicePeers((prev) => {
            const next = { ...prev };
            if (payload.channel_id) {
              next[payload.peer_id] = {
                display_name: payload.display_name,
                channel_id: payload.channel_id,
              };
            } else {
              delete next[payload.peer_id];
            }
            return next;
          });
          break;
        }
        case "voice_audio": {
          voiceEngineRef.current?.playIncoming(
            payload.peer_id,
            payload.sample_rate,
            payload.pcm_base64
          );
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
      voiceEngineRef.current?.stop();
    };
  }, []);

  const messageById = useMemo(() => {
    const map = new Map<string, MessageDto>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  const visibleMessages = useMemo(() => {
    const curKey = viewKey(activeView);
    const q = searchQuery.trim().toLowerCase();
    return messages.filter((m) => {
      if (messageViewKey(m, selfPeerId) !== curKey) return false;
      if (!q) return true;
      return (
        m.content.toLowerCase().includes(q) ||
        m.sender_name.toLowerCase().includes(q) ||
        (m.attachment?.file_name.toLowerCase().includes(q) ?? false)
      );
    });
  }, [messages, activeView, selfPeerId, searchQuery]);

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
    const currentReply = replyTo;
    setReplyTo(null);

    try {
      const sent = await invoke<MessageDto>("send_chat_message", {
        scope: viewToScope(activeView),
        content: text,
        replyTo: currentReply ? currentReply.id : null,
      });
      setMessages((prev) => (prev.some((m) => m.id === sent.id) ? prev : [...prev, sent]));
    } catch (err) {
      showToast(`送信エラー: ${String(err)}`);
    }
  };

  const handleUploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;

    setUploadingFile(true);
    try {
      for (const file of list) {
        if (file.size > 50 * 1024 * 1024) {
          showToast(`${file.name} は50MBを超えているため送信できません`);
          continue;
        }
        const dataBase64 = await fileToBase64(file);
        const sent = await invoke<MessageDto>("send_file_base64", {
          scope: viewToScope(activeView),
          fileName: file.name,
          mimeType: file.type || "application/octet-stream",
          caption: draft.trim(),
          dataBase64,
          replyTo: replyTo ? replyTo.id : null,
        });
        setDraft("");
        setReplyTo(null);
        setMessages((prev) => (prev.some((m) => m.id === sent.id) ? prev : [...prev, sent]));
      }
    } catch (err) {
      showToast(`ファイル送信エラー: ${String(err)}`);
    } finally {
      setUploadingFile(false);
    }
  };

  const handleToggleReaction = async (msg: MessageDto, emoji: string) => {
    const current = reactions[msg.id]?.[emoji] || [];
    const already = current.includes(selfPeerId);
    const added = !already;

    // Optimistic update
    setReactions((prev) => {
      const msgMap = { ...(prev[msg.id] || {}) };
      const set = new Set(msgMap[emoji] || []);
      if (added) set.add(selfPeerId);
      else set.delete(selfPeerId);
      if (set.size === 0) delete msgMap[emoji];
      else msgMap[emoji] = Array.from(set);
      return { ...prev, [msg.id]: msgMap };
    });

    try {
      await invoke("send_reaction", {
        scope: viewToScope(activeView),
        messageId: msg.id,
        emoji,
        added,
      });
    } catch {
      // ignore if offline
    }
  };

  const handleJoinVoice = async (channelId: string) => {
    try {
      if (!voiceEngineRef.current) {
        voiceEngineRef.current = new VoiceEngine();
      }
      voiceEngineRef.current.muted = micMuted;
      voiceEngineRef.current.setDeafened(speakerDeafened);
      voiceEngineRef.current.setVolume(settings.outputVolume);

      await voiceEngineRef.current.start(
        settings,
        (sampleRate, pcmBase64) => {
          invoke("send_voice_frame", { sampleRate, pcmBase64 }).catch(() => {});
        },
        (level) => setSelfSpeaking(level > 8)
      );

      await invoke("join_voice", { channelId });
      setVoiceChannel(channelId);
      showToast("ボイス通話に接続しました");
    } catch (err) {
      showToast(`マイク取得または通話接続に失敗しました: ${String(err)}`);
      voiceEngineRef.current?.stop();
    }
  };

  const handleLeaveVoice = async () => {
    voiceEngineRef.current?.stop();
    setSelfSpeaking(false);
    setVoiceChannel(null);
    try {
      await invoke("leave_voice");
    } catch {
      // ignore
    }
  };

  const toggleMute = () => {
    const next = !micMuted;
    setMicMuted(next);
    if (voiceEngineRef.current) voiceEngineRef.current.muted = next;
  };

  const toggleDeafen = () => {
    const next = !speakerDeafened;
    setSpeakerDeafened(next);
    voiceEngineRef.current?.setDeafened(next);
  };

  const handleDraftChange = (value: string) => {
    setDraft(value);
    if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
    const scope = viewToScope(activeView);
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

  const handleSaveDisplayName = async (name: string) => {
    await invoke("set_display_name", { name });
    setDisplayName(name);
    showToast(`表示名を「${name}」に変更しました`);
  };

  const handleClearHistory = async () => {
    await invoke("clear_chat_history");
    setMessages([]);
    setReactions({});
    showToast("ローカルのチャット履歴をクリアしました");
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

  const generalVoiceMembers = useMemo(() => {
    const list: { id: string; name: string; isSelf: boolean }[] = [];
    if (voiceChannel === "voice-general") {
      list.push({ id: selfPeerId, name: displayName, isSelf: true });
    }
    for (const [pid, info] of Object.entries(voicePeers)) {
      if (info.channel_id === "voice-general") {
        list.push({ id: pid, name: info.display_name, isSelf: false });
      }
    }
    return list;
  }, [voiceChannel, voicePeers, selfPeerId, displayName]);

  const typingList = Object.values(typingUsers);
  const textSizeClass =
    settings.fontSize === "sm"
      ? "text-[13px]"
      : settings.fontSize === "lg"
      ? "text-[17px]"
      : "text-[15px]";

  return (
    <div
      className="flex h-screen w-screen bg-dc-bg text-dc-text overflow-hidden font-sans relative"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDraggingFile(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingFile(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDraggingFile(false);
        if (e.dataTransfer.files?.length) {
          handleUploadFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Drag & Drop File Overlay */}
      {isDraggingFile && (
        <div className="fixed inset-0 z-40 bg-dc-blurple/30 backdrop-blur-sm border-4 border-dashed border-dc-blurple flex items-center justify-center pointer-events-none">
          <div className="bg-dc-rail px-8 py-6 rounded-2xl shadow-2xl text-center">
            <Upload className="w-12 h-12 text-dc-blurple mx-auto mb-2" />
            <div className="text-lg font-bold text-white">
              ここにドロップして「{activeHeader.title}」へ送信
            </div>
            <div className="text-xs text-dc-muted mt-1">
              画像・動画・その他ファイル対応（最大 50MB）
            </div>
          </div>
        </div>
      )}

      {/* Hidden File Input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            handleUploadFiles(e.target.files);
            e.target.value = "";
          }
        }}
      />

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

      {/* 2. Left Channel, Voice & DM Sidebar */}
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
          {/* Text Channels */}
          <div>
            <div className="flex items-center justify-between px-2 mb-1 text-[11px] font-semibold uppercase tracking-wider text-dc-muted">
              <span>テキストチャンネル</span>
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

          {/* Voice Channel */}
          <div>
            <div className="px-2 mb-1 text-[11px] font-semibold uppercase tracking-wider text-dc-muted">
              ボイスチャンネル
            </div>
            <button
              onClick={() =>
                voiceChannel === "voice-general"
                  ? handleLeaveVoice()
                  : handleJoinVoice("voice-general")
              }
              className={`w-full flex items-center justify-between px-2 py-1.5 rounded-md text-sm transition-colors ${
                voiceChannel === "voice-general"
                  ? "bg-dc-green/20 text-white font-medium"
                  : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
              }`}
            >
              <span className="flex items-center gap-2 truncate">
                <Volume2
                  className={`w-4 h-4 shrink-0 ${
                    voiceChannel === "voice-general" ? "text-dc-green" : "opacity-75"
                  }`}
                />
                <span className="truncate">雑談ボイス（全員通話）</span>
              </span>
              {generalVoiceMembers.length > 0 && (
                <span className="text-[11px] text-dc-green font-mono">
                  {generalVoiceMembers.length}
                </span>
              )}
            </button>

            {generalVoiceMembers.length > 0 && (
              <div className="pl-6 pr-2 mt-1 space-y-1">
                {generalVoiceMembers.map((vm) => (
                  <div key={vm.id} className="flex items-center gap-2 text-xs text-dc-text">
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white ${
                        vm.isSelf && selfSpeaking ? "ring-2 ring-dc-green" : ""
                      }`}
                      style={{
                        backgroundColor: avatarColor(
                          vm.id,
                          vm.isSelf ? settings.customAvatarColor : null
                        ),
                      }}
                    >
                      {vm.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="truncate">{vm.name}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Direct Messages */}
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

        {/* Active Voice Connection Bar */}
        {voiceChannel && (
          <div className="bg-[#1e1f22] px-3 py-2 border-t border-white/10 flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-dc-green flex items-center gap-1">
                <Volume2 className="w-3.5 h-3.5" /> 音声接続済み
              </div>
              <div className="text-[11px] text-dc-muted truncate">
                {voiceChannel === "voice-general" ? "雑談ボイス" : "1対1 通話"}
              </div>
            </div>
            <button
              onClick={handleLeaveVoice}
              title="通話を切断"
              className="p-1.5 rounded bg-dc-red/20 hover:bg-dc-red text-dc-red hover:text-white transition-colors"
            >
              <PhoneOff className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Bottom Self Profile & Audio Controls */}
        <div className="h-[56px] bg-dc-panel px-2.5 flex items-center justify-between border-t border-black/20">
          <div className="flex items-center gap-2 min-w-0">
            <div className="relative shrink-0">
              <div
                className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold text-white ${
                  selfSpeaking ? "ring-2 ring-dc-green" : ""
                }`}
                style={{
                  backgroundColor: avatarColor(selfPeerId, settings.customAvatarColor),
                }}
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

          <div className="flex items-center gap-0.5 shrink-0">
            <button
              onClick={toggleMute}
              title={micMuted ? "マイクのミュートを解除" : "マイクをミュート"}
              className={`p-1.5 rounded hover:bg-dc-hover transition-colors ${
                micMuted ? "text-dc-red" : "text-dc-muted hover:text-white"
              }`}
            >
              {micMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <button
              onClick={toggleDeafen}
              title={speakerDeafened ? "スピーカーミュートを解除" : "スピーカーをミュート"}
              className={`p-1.5 rounded hover:bg-dc-hover transition-colors ${
                speakerDeafened ? "text-dc-red" : "text-dc-muted hover:text-white"
              }`}
            >
              {speakerDeafened ? (
                <HeadphoneOff className="w-4 h-4" />
              ) : (
                <Headphones className="w-4 h-4" />
              )}
            </button>
            <button
              onClick={() => setShowSettingsModal(true)}
              title="ユーザー設定"
              className="p-1.5 rounded hover:bg-dc-hover text-dc-muted hover:text-white transition-colors"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* 3. Center Chat Area */}
      <div className="flex-1 flex flex-col min-w-0 bg-dc-bg">
        {/* Chat Header */}
        <div className="h-14 px-5 flex items-center justify-between gap-3 border-b border-black/25 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {activeHeader.icon}
            <span className="font-bold text-white text-[15px] truncate">
              {activeHeader.title}
            </span>
            <span className="text-xs text-dc-muted hidden lg:inline truncate border-l border-white/10 pl-2.5">
              {activeHeader.subtitle}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {activeView.kind === "direct" && (
              <button
                onClick={() => {
                  const ch = dmVoiceChannelId(selfPeerId, activeView.peer_id);
                  if (voiceChannel === ch) handleLeaveVoice();
                  else handleJoinVoice(ch);
                }}
                title="1対1 音声通話を開始 / 終了"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  voiceChannel === dmVoiceChannelId(selfPeerId, activeView.peer_id)
                    ? "bg-dc-red text-white"
                    : "bg-dc-green/20 hover:bg-dc-green text-dc-green hover:text-white"
                }`}
              >
                <Phone className="w-3.5 h-3.5" />
                {voiceChannel === dmVoiceChannelId(selfPeerId, activeView.peer_id)
                  ? "通話終了"
                  : "通話"}
              </button>
            )}

            <div className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-dc-muted absolute left-2.5 pointer-events-none" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="履歴を検索"
                className="w-36 focus:w-48 transition-all bg-dc-rail text-xs text-white placeholder-dc-muted pl-7 pr-6 py-1.5 rounded-md outline-none"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 text-dc-muted hover:text-white"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Toast Banner */}
        {statusToast && (
          <div className="mx-4 mt-2 px-3 py-2 rounded bg-dc-blurple/90 text-white text-xs flex items-center justify-between">
            <span>{statusToast}</span>
            <button onClick={() => setStatusToast(null)}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Messages Feed */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-0.5 select-text">
          {visibleMessages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center text-dc-muted">
              <div className="w-16 h-16 rounded-full bg-dc-sidebar flex items-center justify-center mb-3">
                {activeHeader.icon}
              </div>
              <h2 className="text-xl font-bold text-white mb-1">
                {searchQuery ? "一致するメッセージがありません" : `${activeHeader.title} へようこそ`}
              </h2>
              <p className="text-sm max-w-md">
                {searchQuery
                  ? "検索キーワードを変更してみてください。"
                  : "テキスト・Markdown・画像・動画・ファイルのドラッグ＆ドロップに対応しています。"}
              </p>
            </div>
          ) : (
            visibleMessages.map((msg, idx) => {
              const prev = idx > 0 ? visibleMessages[idx - 1] : null;
              const compact =
                settings.compactMode ||
                (!msg.reply_to &&
                  prev !== null &&
                  prev.sender_id === msg.sender_id &&
                  msg.timestamp_ms - prev.timestamp_ms < 5 * 60 * 1000);
              const repliedMsg = msg.reply_to ? messageById.get(msg.reply_to) : null;
              const msgReactions = reactions[msg.id] || {};
              const reactionEntries = Object.entries(msgReactions);

              return (
                <div
                  key={msg.id}
                  className={`group relative flex gap-3.5 px-2 py-0.5 rounded hover:bg-black/10 ${
                    compact ? "" : "mt-3 pt-1"
                  }`}
                >
                  {/* Hover Action Bar (Quick Reactions + Reply) */}
                  <div className="hidden group-hover:flex items-center gap-0.5 absolute -top-3.5 right-3 bg-dc-sidebar border border-white/10 rounded-md shadow-lg px-1 py-0.5 z-10">
                    {QUICK_EMOJIS.map((em) => (
                      <button
                        key={em}
                        onClick={() => handleToggleReaction(msg, em)}
                        className="w-6 h-6 rounded hover:bg-dc-hover flex items-center justify-center text-sm"
                        title={`${em} でリアクション`}
                      >
                        {em}
                      </button>
                    ))}
                    <div className="w-[1px] h-4 bg-white/10 mx-0.5" />
                    <button
                      onClick={() => setReplyTo(msg)}
                      className="p-1 rounded hover:bg-dc-hover text-dc-muted hover:text-white"
                      title="このメッセージに返信"
                    >
                      <Reply className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {compact ? (
                    <div className="w-10 shrink-0 text-[10px] text-dc-muted/0 group-hover:text-dc-muted text-right pt-1 font-mono">
                      {formatTime(msg.timestamp_ms)}
                    </div>
                  ) : (
                    <div
                      className="w-10 h-10 rounded-full shrink-0 flex items-center justify-center text-sm font-bold text-white mt-0.5"
                      style={{
                        backgroundColor: avatarColor(
                          msg.sender_id,
                          msg.sender_id === selfPeerId ? settings.customAvatarColor : null
                        ),
                      }}
                    >
                      {msg.sender_name.slice(0, 1).toUpperCase()}
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    {repliedMsg && (
                      <div className="flex items-center gap-1.5 text-xs text-dc-muted mb-0.5 pl-2 border-l-2 border-dc-blurple/70 truncate">
                        <Reply className="w-3 h-3 shrink-0" />
                        <span className="font-medium text-dc-text">{repliedMsg.sender_name}:</span>
                        <span className="truncate">
                          {repliedMsg.content || repliedMsg.attachment?.file_name || "添付ファイル"}
                        </span>
                      </div>
                    )}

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

                    {msg.content && (
                      <div className={`${textSizeClass} text-dc-text`}>
                        <MarkdownText text={msg.content} />
                      </div>
                    )}

                    {msg.attachment && (
                      <AttachmentView
                        attachment={msg.attachment}
                        onImageClick={(url, name) => setLightboxImage({ url, name })}
                      />
                    )}

                    {reactionEntries.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mt-1.5">
                        {reactionEntries.map(([emoji, peerList]) => {
                          const mine = peerList.includes(selfPeerId);
                          return (
                            <button
                              key={emoji}
                              onClick={() => handleToggleReaction(msg, emoji)}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border transition-colors ${
                                mine
                                  ? "bg-dc-blurple/25 border-dc-blurple text-white"
                                  : "bg-dc-sidebar border-white/10 text-dc-text hover:border-white/25"
                              }`}
                            >
                              <span>{emoji}</span>
                              <span className="font-mono text-[11px]">{peerList.length}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
          <div ref={bottomRef} />
        </div>

        {/* Collapsible Diagnostic Log & Nearby Rooms Drawer */}
        {showDiagPanel && (
          <div className="h-52 bg-dc-rail border-t border-white/10 flex flex-col shrink-0">
            <div className="px-4 py-1.5 bg-dc-panel flex items-center justify-between text-xs border-b border-black/30">
              <div className="flex items-center gap-2 font-semibold text-white">
                <Terminal className="w-3.5 h-3.5 text-dc-blurple" />
                <span>接続ログ・周辺ルーム診断</span>
                <span className="text-dc-muted font-mono">({listenAddr})</span>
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
              <div className="flex-1 overflow-y-auto p-2.5 font-mono text-[11px] space-y-1 select-text border-r border-white/10">
                {logs.map((entry, idx) => (
                  <div key={idx} className="text-dc-text/90 break-all">
                    <span className="text-dc-muted mr-2">[{formatLogTime(entry.timestamp_ms)}]</span>
                    <span>{entry.message}</span>
                  </div>
                ))}
                <div ref={logBottomRef} />
              </div>

              <div className="w-60 overflow-y-auto p-2.5 space-y-1.5">
                <div className="text-[11px] font-semibold text-dc-muted">
                  検出された周辺空間 ({nearbyRooms.length})
                </div>
                {nearbyRooms.length === 0 ? (
                  <div className="text-[11px] text-dc-muted/70">
                    「周辺空間をスキャン」で周囲のホスト一覧を表示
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

        {/* Typing Indicator */}
        <div className="h-5 px-5 text-xs text-dc-muted flex items-center">
          {uploadingFile ? (
            <span className="text-dc-blurple font-medium">ファイルを送信中...</span>
          ) : typingList.length > 0 ? (
            <span>
              <strong className="text-dc-text">{typingList.join(", ")}</strong> が入力中...
            </span>
          ) : null}
        </div>

        {/* Reply Banner */}
        {replyTo && (
          <div className="mx-4 px-3 py-1.5 rounded-t-lg bg-dc-sidebar border-x border-t border-white/10 flex items-center justify-between text-xs text-dc-muted">
            <span className="truncate">
              <strong className="text-white">{replyTo.sender_name}</strong> への返信:{" "}
              {replyTo.content || replyTo.attachment?.file_name || "添付ファイル"}
            </span>
            <button onClick={() => setReplyTo(null)} className="hover:text-white ml-2">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Composer */}
        <div className="px-4 pb-5 pt-0.5 shrink-0">
          <div
            className={`bg-dc-input flex items-end px-3 py-2 gap-2 ${
              replyTo ? "rounded-b-lg" : "rounded-lg"
            }`}
          >
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadingFile}
              title="画像・動画・ファイルを添付（ドラッグ＆ドロップも可）"
              className="p-2 rounded-md hover:bg-dc-hover text-dc-muted hover:text-white transition-colors shrink-0"
            >
              <Paperclip className="w-5 h-5" />
            </button>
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
              placeholder={`${activeHeader.title} にメッセージを送信... (**太字**, \`コード\`, ファイルD&D対応)`}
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
                style={{
                  backgroundColor: avatarColor(selfPeerId, settings.customAvatarColor),
                }}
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

      {/* Image Lightbox Modal */}
      {lightboxImage && (
        <div
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-6 cursor-zoom-out"
        >
          <img
            src={lightboxImage.url}
            alt={lightboxImage.name}
            className="max-w-full max-h-[85vh] rounded-lg shadow-2xl"
          />
          <div className="mt-3 text-xs text-dc-muted">{lightboxImage.name}</div>
        </div>
      )}

      {/* Full Settings Modal */}
      <SettingsModal
        open={showSettingsModal}
        onClose={() => setShowSettingsModal(false)}
        displayName={displayName}
        selfPeerId={selfPeerId}
        selfShortId={selfShortId}
        listenAddr={listenAddr}
        wifiStatus={wifiStatus}
        settings={settings}
        onUpdateSettings={setSettings}
        onSaveDisplayName={handleSaveDisplayName}
        onReconnectWifi={handleAutoReconnect}
        onClearHistory={handleClearHistory}
      />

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
