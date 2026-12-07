import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowDown,
  AtSign,
  Copy,
  FileText,
  Hash,
  HeadphoneOff,
  Headphones,
  Link as LinkIcon,
  Loader2,
  MessageSquare,
  Mic,
  MicOff,
  Paperclip,
  Phone,
  PhoneOff,
  Plus,
  Radio,
  RefreshCw,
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
  type PendingAttachment,
  type ReactionsMap,
  type RoomDto,
  type ToastItem,
  type ToastKind,
  type UserSettings,
  type WifiStatusDto,
} from "./types";
import { playNotificationChime, VoiceEngine } from "./utils/audio";
import {
  avatarColor,
  dayKey,
  dayLabel,
  dmVoiceChannelId,
  fileToBase64,
  formatLogTime,
  formatSize,
  initial,
  messagePreview,
  messageViewKey,
  scopeViewKey,
  viewKey,
  viewToScope,
} from "./utils/format";
import { SettingsModal } from "./components/SettingsModal";
import { MessageItem } from "./components/MessageItem";
import { Modal } from "./components/Modal";
import { ToastStack } from "./components/ToastStack";
import { GroupModal } from "./components/GroupModal";
import { MentionContext, type MentionInfo } from "./components/MarkdownText";
import {
  activeMentionQuery,
  decodeMentions,
  encodeMentions,
  EVERYONE_ID,
  filterCandidates,
  mentionsPeer,
  type MentionCandidate,
} from "./utils/mentions";

const SETTINGS_KEY = "directcord_settings_v1";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 8000;
const TYPING_SEND_INTERVAL_MS = 2500;
const TYPING_IDLE_MS = 3000;
const TYPING_DISPLAY_MS = 4000;
const NEAR_BOTTOM_PX = 140;
const MAX_PENDING = 10;
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;

interface LocalFileDto {
  path: string;
  name: string;
  size: number;
  mime_type: string;
}

let pendingSeq = 0;

function revokePreview(item: PendingAttachment) {
  if (item.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
}

function loadSettings(): UserSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    // ignore corrupted settings
  }
  return DEFAULT_SETTINGS;
}

interface TypingEntry {
  name: string;
  viewKey: string;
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
  const [loaded, setLoaded] = useState(false);

  const [settings, setSettings] = useState<UserSettings>(loadSettings);
  const [activeView, setActiveView] = useState<ActiveView>({ kind: "broadcast" });
  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({});
  const [typingUsers, setTypingUsers] = useState<Record<string, TypingEntry>>({});
  const [searchQuery, setSearchQuery] = useState("");

  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<MessageDto | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [uploading, setUploading] = useState<{ name: string; index: number; total: number } | null>(
    null
  );
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const [mentionState, setMentionState] = useState<{ start: number; query: string; index: number } | null>(
    null
  );
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null);
  const [newBelow, setNewBelow] = useState(0);
  const [atBottom, setAtBottom] = useState(true);

  // Voice state
  const [voiceChannel, setVoiceChannel] = useState<string | null>(null);
  const [voicePeers, setVoicePeers] = useState<
    Record<string, { display_name: string; channel_id: string }>
  >({});
  const [micMuted, setMicMuted] = useState(false);
  const [speakerDeafened, setSpeakerDeafened] = useState(false);
  const [selfSpeaking, setSelfSpeaking] = useState(false);
  const [speakingPeers, setSpeakingPeers] = useState<string[]>([]);
  const [joiningVoice, setJoiningVoice] = useState(false);

  // Modals & drawers
  const [groupModal, setGroupModal] = useState<{ open: boolean; group: GroupDto | null }>({
    open: false,
    group: null,
  });
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showManualModal, setShowManualModal] = useState(false);
  const [manualAddr, setManualAddr] = useState("192.168.137.1:45679");
  const [connectingManual, setConnectingManual] = useState(false);
  const [showDiagPanel, setShowDiagPanel] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const activeViewRef = useRef<ActiveView>(activeView);
  const selfPeerIdRef = useRef<string>(selfPeerId);
  const settingsRef = useRef<UserSettings>(settings);
  const reactionsRef = useRef<ReactionsMap>(reactions);
  const peersRef = useRef<PeerDto[]>(peers);
  const groupsRef = useRef<GroupDto[]>(groups);
  const peerNamesRef = useRef<Record<string, string>>({});
  const pendingRef = useRef<PendingAttachment[]>(pending);
  const lastNotifyAtRef = useRef(0);
  const encodeCandidatesRef = useRef<MentionCandidate[]>([]);
  const loadedRef = useRef(false);
  const voiceEngineRef = useRef<VoiceEngine | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const logBottomRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const newIdsRef = useRef<Set<string>>(new Set());
  const typingTimersRef = useRef<Map<string, number>>(new Map());
  const typingIdleTimerRef = useRef<number | null>(null);
  const lastTypingSentRef = useRef<{ key: string; at: number } | null>(null);
  const toastIdRef = useRef(0);
  const dragDepthRef = useRef(0);
  const lastAudioAtRef = useRef<Map<string, number>>(new Map());

  // ---------- Toasts ----------
  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (text: string, kind: ToastKind = "info", action?: ToastItem["action"]) => {
      const id = ++toastIdRef.current;
      setToasts((prev) => [...prev.slice(-3), { id, kind, text, action }]);
      window.setTimeout(() => dismissToast(id), kind === "error" ? 6500 : action ? 6000 : 3500);
    },
    [dismissToast]
  );

  // ---------- Ref sync ----------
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
    setEditingId(null);
    setNewBelow(0);
  }, [activeView]);

  useEffect(() => {
    selfPeerIdRef.current = selfPeerId;
  }, [selfPeerId]);

  useEffect(() => {
    reactionsRef.current = reactions;
  }, [reactions]);

  useEffect(() => {
    peersRef.current = peers;
  }, [peers]);

  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);

  // Release preview blobs when the app goes away.
  useEffect(() => () => pendingRef.current.forEach(revokePreview), []);

  useEffect(() => {
    settingsRef.current = settings;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore quota errors
    }
    voiceEngineRef.current?.setVolume(settings.outputVolume);
  }, [settings]);

  const markNew = (id: string) => {
    newIdsRef.current.add(id);
    window.setTimeout(() => newIdsRef.current.delete(id), 1200);
  };

  // ---------- Backend wiring ----------
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const typingTimers = typingTimersRef.current;

    invoke<InitialStateDto>("get_initial_state")
      .then((state) => {
        setSelfPeerId(state.self_peer_id);
        selfPeerIdRef.current = state.self_peer_id;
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
      .catch((err) => pushToast(`初期化エラー: ${String(err)}`, "error"))
      .finally(() => {
        loadedRef.current = true;
        setLoaded(true);
      });

    listen<AppEventDto>("directcord://event", (event) => {
      const payload = event.payload;
      switch (payload.type) {
        case "wifi_status":
          setWifiStatus(payload.status);
          break;
        case "peer_connected": {
          const known = peersRef.current.some((p) => p.peer_id === payload.peer.peer_id);
          setPeers((prev) =>
            prev.some((p) => p.peer_id === payload.peer.peer_id)
              ? prev.map((p) => (p.peer_id === payload.peer.peer_id ? payload.peer : p))
              : [...prev, payload.peer]
          );
          if (!known && loadedRef.current) {
            pushToast(`${payload.peer.display_name} が接続しました`, "success");
          }
          break;
        }
        case "peer_disconnected": {
          const leaving = peersRef.current.find((p) => p.peer_id === payload.peer_id);
          setPeers((prev) => prev.filter((p) => p.peer_id !== payload.peer_id));
          setVoicePeers((prev) => {
            if (!prev[payload.peer_id]) return prev;
            const next = { ...prev };
            delete next[payload.peer_id];
            return next;
          });
          setTypingUsers((prev) => {
            if (!prev[payload.peer_id]) return prev;
            const next = { ...prev };
            delete next[payload.peer_id];
            return next;
          });
          if (leaving) pushToast(`${leaving.display_name} が切断しました`, "info");
          break;
        }
        case "group_created":
          setGroups((prev) =>
            prev.some((g) => g.id === payload.group.id)
              ? prev.map((g) => (g.id === payload.group.id ? payload.group : g))
              : [...prev, payload.group]
          );
          break;
        case "group_removed": {
          setGroups((prev) => prev.filter((g) => g.id !== payload.group_id));
          const cur = activeViewRef.current;
          if (cur.kind === "group" && cur.group_id === payload.group_id) {
            setActiveView({ kind: "broadcast" });
          }
          break;
        }
        case "message": {
          const msg = payload.message;
          markNew(msg.id);
          setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
          const self = selfPeerIdRef.current;
          const key = messageViewKey(msg, self);
          const curKey = viewKey(activeViewRef.current);
          if (msg.sender_id !== self) {
            // The sender has obviously stopped typing.
            setTypingUsers((prev) => {
              if (!prev[msg.sender_id]) return prev;
              const next = { ...prev };
              delete next[msg.sender_id];
              return next;
            });
            if (key !== curKey) {
              setUnreadCounts((prev) => ({ ...prev, [key]: (prev[key] || 0) + 1 }));
            }
            const unfocused = !document.hasFocus() || document.hidden;
            if (settingsRef.current.notificationSound && (key !== curKey || unfocused)) {
              playNotificationChime();
            }
            const mentioned = mentionsPeer(msg.content, self);
            const mode = settingsRef.current.notifyMode;
            const wants =
              mode === "all" || (mode === "mentions" && (mentioned || msg.scope.kind === "direct"));
            if (wants && (unfocused || key !== curKey)) {
              const now = Date.now();
              if (now - lastNotifyAtRef.current > 800) {
                lastNotifyAtRef.current = now;
                const scope = msg.scope;
                let where = "全体";
                if (scope.kind === "direct") where = "DM";
                else if (scope.kind === "group") {
                  const gid = scope.group_id;
                  where = `#${groupsRef.current.find((g) => g.id === gid)?.name ?? "グループ"}`;
                }
                const text = msg.content
                  ? decodeMentions(msg.content, peerNamesRef.current)
                  : `📎 ${msg.attachment?.file_name ?? "ファイル"}`;
                invoke("notify", {
                  title: `${mentioned ? "🔔 " : ""}${msg.sender_name}（${where}）`,
                  body: text,
                }).catch(() => {});
              }
            }
          }
          break;
        }
        case "message_edited":
          setMessages((prev) =>
            prev.map((m) =>
              m.id === payload.message_id
                ? { ...m, content: payload.content, edited_at_ms: payload.edited_at_ms }
                : m
            )
          );
          break;
        case "message_deleted":
          setMessages((prev) => prev.filter((m) => m.id !== payload.message_id));
          setReactions((prev) => {
            if (!prev[payload.message_id]) return prev;
            const next = { ...prev };
            delete next[payload.message_id];
            return next;
          });
          break;
        case "typing": {
          const pid = payload.peer_id;
          const existing = typingTimers.get(pid);
          if (existing) window.clearTimeout(existing);
          if (payload.is_typing) {
            const vk = scopeViewKey(payload.scope, pid, selfPeerIdRef.current);
            setTypingUsers((prev) => ({ ...prev, [pid]: { name: payload.display_name, viewKey: vk } }));
            typingTimers.set(
              pid,
              window.setTimeout(() => {
                typingTimers.delete(pid);
                setTypingUsers((prev) => {
                  const next = { ...prev };
                  delete next[pid];
                  return next;
                });
              }, TYPING_DISPLAY_MS)
            );
          } else {
            typingTimers.delete(pid);
            setTypingUsers((prev) => {
              if (!prev[pid]) return prev;
              const next = { ...prev };
              delete next[pid];
              return next;
            });
          }
          break;
        }
        case "reaction":
          setReactions((prev) => applyReaction(prev, payload.message_id, payload.emoji, payload.peer_id, payload.added));
          break;
        case "voice_state":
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
        case "voice_audio":
          lastAudioAtRef.current.set(payload.peer_id, performance.now());
          voiceEngineRef.current?.playIncoming(
            payload.peer_id,
            payload.sample_rate,
            payload.pcm_base64
          );
          break;
        case "log":
          setLogs((prev) => [...prev.slice(-199), payload.entry]);
          break;
      }
    }).then((fn) => {
      // StrictMode mounts effects twice in dev: never leak a duplicate listener.
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
      typingTimers.forEach((t) => window.clearTimeout(t));
      typingTimers.clear();
      voiceEngineRef.current?.stop();
    };
  }, [pushToast]);

  // Derive "who is speaking" from incoming audio at a low, fixed rate.
  useEffect(() => {
    if (!voiceChannel) {
      setSpeakingPeers([]);
      return;
    }
    const timer = window.setInterval(() => {
      const now = performance.now();
      const active: string[] = [];
      lastAudioAtRef.current.forEach((at, pid) => {
        if (now - at < 350) active.push(pid);
      });
      active.sort();
      setSpeakingPeers((prev) =>
        prev.length === active.length && prev.every((p, i) => p === active[i]) ? prev : active
      );
    }, 200);
    return () => window.clearInterval(timer);
  }, [voiceChannel]);

  // ---------- Derived data ----------
  const messageById = useMemo(() => {
    const map = new Map<string, MessageDto>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  const peerNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const m of messages) map[m.sender_id] = m.sender_name;
    for (const p of peers) map[p.peer_id] = p.display_name;
    if (selfPeerId) map[selfPeerId] = displayName;
    return map;
  }, [messages, peers, selfPeerId, displayName]);

  useEffect(() => {
    peerNamesRef.current = peerNames;
  }, [peerNames]);

  const curKey = viewKey(activeView);

  const viewMessages = useMemo(
    () => messages.filter((m) => messageViewKey(m, selfPeerId) === curKey),
    [messages, selfPeerId, curKey]
  );

  const searchTerm = searchQuery.trim().toLowerCase();
  const visibleMessages = useMemo(() => {
    if (!searchTerm) return viewMessages;
    return viewMessages.filter(
      (m) =>
        decodeMentions(m.content, peerNames).toLowerCase().includes(searchTerm) ||
        m.sender_name.toLowerCase().includes(searchTerm) ||
        (m.attachment?.file_name.toLowerCase().includes(searchTerm) ?? false)
    );
  }, [viewMessages, searchTerm, peerNames]);

  const activePeerOnline =
    activeView.kind !== "direct" || peers.some((p) => p.peer_id === activeView.peer_id);

  const activeGroup =
    activeView.kind === "group" ? groups.find((g) => g.id === activeView.group_id) ?? null : null;

  // People that can be @mentioned in the current channel.
  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    const list: MentionCandidate[] = [];
    const seen = new Set<string>();
    const add = (id: string) => {
      if (!id || id === selfPeerId || seen.has(id)) return;
      seen.add(id);
      list.push({ id, name: peerNames[id] ?? id.slice(0, 8) });
    };
    if (activeView.kind === "direct") {
      add(activeView.peer_id);
      return list;
    }
    list.push({ id: EVERYONE_ID, name: "everyone" });
    seen.add(EVERYONE_ID);
    if (activeView.kind === "group") {
      activeGroup?.members.forEach(add);
    } else {
      peers.forEach((p) => add(p.peer_id));
      Object.keys(peerNames).forEach(add);
    }
    return list;
  }, [activeView, activeGroup, peers, peerNames, selfPeerId]);

  // Everyone we know by name, for turning "@Name" into mention tokens when sending.
  const encodeCandidates = useMemo<MentionCandidate[]>(() => {
    const online = new Set(peers.map((p) => p.peer_id));
    return Object.entries(peerNames)
      .filter(([id]) => id !== selfPeerId)
      .sort(([a], [b]) => Number(online.has(b)) - Number(online.has(a)))
      .map(([id, name]) => ({ id, name }));
  }, [peerNames, peers, selfPeerId]);

  useEffect(() => {
    encodeCandidatesRef.current = encodeCandidates;
  }, [encodeCandidates]);

  const mentionOptions = useMemo(
    () => (mentionState ? filterCandidates(mentionCandidates, mentionState.query) : []),
    [mentionState, mentionCandidates]
  );

  const mentionInfo = useMemo<MentionInfo>(
    () => ({
      names: peerNames,
      selfId: selfPeerId,
      onMentionClick: (id: string) => setActiveView({ kind: "direct", peer_id: id }),
    }),
    [peerNames, selfPeerId]
  );

  const activeHeader = useMemo(() => {
    if (activeView.kind === "broadcast") {
      return {
        title: "全体",
        subtitle: "アプリ起動中の全員にパスワード不要で届くブロードキャスト空間",
        icon: <Radio className="w-5 h-5 text-dc-green" />,
      };
    }
    if (activeView.kind === "group") {
      return {
        title: activeGroup ? activeGroup.name : activeView.group_id,
        subtitle: activeGroup ? `グループチャット ・ メンバー ${activeGroup.members.length}人` : "グループ",
        icon: <Hash className="w-5 h-5 text-dc-muted" />,
      };
    }
    const p = peers.find((x) => x.peer_id === activeView.peer_id);
    return {
      title: p ? p.display_name : peerNames[activeView.peer_id] ?? activeView.peer_id.slice(0, 8),
      subtitle: p ? `1対1 ダイレクトメッセージ ・ ${p.addr}` : "オフライン",
      icon: <MessageSquare className="w-5 h-5 text-dc-blurple" />,
    };
  }, [activeView, activeGroup, peers, peerNames]);

  const dmPeers = useMemo(() => {
    const map = new Map<string, { peer_id: string; name: string; online: boolean; lastAt: number }>();
    for (const p of peers) {
      map.set(p.peer_id, { peer_id: p.peer_id, name: p.display_name, online: true, lastAt: 0 });
    }
    for (const m of messages) {
      if (m.scope.kind !== "direct") continue;
      const other = m.sender_id === selfPeerId ? m.scope.peer_id : m.sender_id;
      const entry = map.get(other);
      if (entry) {
        entry.lastAt = Math.max(entry.lastAt, m.timestamp_ms);
      } else {
        map.set(other, {
          peer_id: other,
          name: peerNames[other] ?? other.slice(0, 8),
          online: false,
          lastAt: m.timestamp_ms,
        });
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => Number(b.online) - Number(a.online) || b.lastAt - a.lastAt
    );
  }, [peers, messages, selfPeerId, peerNames]);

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

  const typingHere = Object.values(typingUsers)
    .filter((t) => t.viewKey === curKey)
    .map((t) => t.name);

  const totalUnread = Object.values(unreadCounts).reduce((a, b) => a + b, 0);
  useEffect(() => {
    document.title = totalUnread > 0 ? `(${totalUnread}) DirectCord` : "DirectCord";
    invoke("set_unread_count", { count: totalUnread }).catch(() => {});
  }, [totalUnread]);

  useEffect(() => {
    invoke("set_close_to_tray", { enabled: settings.closeToTray }).catch(() => {});
  }, [settings.closeToTray]);

  const textSizeClass =
    settings.fontSize === "sm" ? "text-[13px]" : settings.fontSize === "lg" ? "text-[17px]" : "text-[15px]";

  // ---------- Scrolling ----------
  const scrollToBottom = useCallback((smooth: boolean) => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    setNewBelow(0);
  }, []);

  const handleFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    atBottomRef.current = near;
    setAtBottom(near);
    if (near) setNewBelow(0);
  };

  // Jump to the bottom when switching channels or after the first load.
  useLayoutEffect(() => {
    atBottomRef.current = true;
    setAtBottom(true);
    scrollToBottom(false);
  }, [curKey, loaded, scrollToBottom]);

  // New messages: follow along only if already at the bottom (or it is our own message).
  const lastVisibleId = visibleMessages[visibleMessages.length - 1]?.id;
  const prevLastIdRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const prevId = prevLastIdRef.current;
    prevLastIdRef.current = lastVisibleId;
    if (!lastVisibleId || prevId === lastVisibleId || prevId === undefined) return;
    const last = visibleMessages[visibleMessages.length - 1];
    if (atBottomRef.current || last.sender_id === selfPeerId) {
      scrollToBottom(!settingsRef.current.reduceMotion);
    } else if (newIdsRef.current.has(last.id)) {
      setNewBelow((n) => n + 1);
    }
  }, [lastVisibleId, visibleMessages, selfPeerId, scrollToBottom]);

  useEffect(() => {
    if (showDiagPanel) logBottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [logs.length, showDiagPanel]);

  // Auto-grow composer.
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);

  const jumpToMessage = useCallback(
    (id: string) => {
      const go = () => {
        const el = document.getElementById(`msg-${id}`);
        if (!el) {
          pushToast("元のメッセージが見つかりません", "info");
          return;
        }
        el.scrollIntoView({ behavior: settingsRef.current.reduceMotion ? "auto" : "smooth", block: "center" });
        setFlashId(id);
        window.setTimeout(() => setFlashId((cur) => (cur === id ? null : cur)), 1700);
      };
      if (searchQuery) {
        setSearchQuery("");
        window.setTimeout(go, 60);
      } else {
        go();
      }
    },
    [searchQuery, pushToast]
  );

  // ---------- Typing ----------
  const stopTyping = useCallback(() => {
    if (typingIdleTimerRef.current) {
      window.clearTimeout(typingIdleTimerRef.current);
      typingIdleTimerRef.current = null;
    }
    const last = lastTypingSentRef.current;
    if (last) {
      lastTypingSentRef.current = null;
      invoke("send_typing", { scope: viewToScope(activeViewRef.current), isTyping: false }).catch(
        () => {}
      );
    }
  }, []);

  const handleDraftChange = (value: string, caret?: number) => {
    setDraft(value);
    const q = activeMentionQuery(value, caret ?? value.length);
    setMentionState((prev) =>
      q ? { start: q.start, query: q.query, index: prev && prev.start === q.start ? prev.index : 0 } : null
    );
    if (!value.trim()) {
      stopTyping();
      return;
    }
    const now = Date.now();
    const last = lastTypingSentRef.current;
    if (!last || last.key !== curKey || now - last.at > TYPING_SEND_INTERVAL_MS) {
      lastTypingSentRef.current = { key: curKey, at: now };
      invoke("send_typing", { scope: viewToScope(activeView), isTyping: true }).catch(() => {});
    }
    if (typingIdleTimerRef.current) window.clearTimeout(typingIdleTimerRef.current);
    typingIdleTimerRef.current = window.setTimeout(stopTyping, TYPING_IDLE_MS);
  };

  // Stop the typing indicator when leaving a channel.
  useEffect(() => stopTyping, [curKey, stopTyping]);

  // ---------- Actions ----------
  const applyMention = (candidate: MentionCandidate) => {
    if (!mentionState) return;
    const el = composerRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, mentionState.start);
    const insert = `@${candidate.id === EVERYONE_ID ? "everyone" : candidate.name} `;
    const next = before + insert + draft.slice(caret);
    setDraft(next);
    setMentionState(null);
    window.requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const pos = before.length + insert.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const addPendingFiles = useCallback(
    (files: File[]) => {
      const room = MAX_PENDING - pendingRef.current.length;
      const next: PendingAttachment[] = [];
      for (const f of files) {
        if (f.size > MAX_FILE_BYTES) {
          pushToast(`${f.name || "ファイル"} は50MBを超えているため送信できません`, "error");
          continue;
        }
        if (next.length >= room) {
          pushToast(`一度に添付できるのは ${MAX_PENDING} 件までです`, "error");
          break;
        }
        const isImage = f.type.startsWith("image/");
        // Image data pasted from the clipboard arrives as a generic "image.png".
        const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        const name = !f.name || (isImage && /^image\.\w+$/.test(f.name)) ? `pasted-${stamp}.${ext}` : f.name;
        next.push({
          key: `p${++pendingSeq}`,
          name,
          size: f.size,
          mime: f.type || "application/octet-stream",
          file: f,
          previewUrl: isImage ? URL.createObjectURL(f) : undefined,
        });
      }
      if (next.length) {
        setPending((prev) => [...prev, ...next]);
        composerRef.current?.focus();
      }
    },
    [pushToast]
  );

  const addPendingPaths = useCallback(
    (files: LocalFileDto[]) => {
      const room = MAX_PENDING - pendingRef.current.length;
      const next: PendingAttachment[] = [];
      for (const f of files) {
        if (f.size > MAX_FILE_BYTES) {
          pushToast(`${f.name} は50MBを超えているため送信できません`, "error");
          continue;
        }
        if (next.length >= room) {
          pushToast(`一度に添付できるのは ${MAX_PENDING} 件までです`, "error");
          break;
        }
        next.push({ key: `p${++pendingSeq}`, name: f.name, size: f.size, mime: f.mime_type, path: f.path });
      }
      if (!next.length) return;
      setPending((prev) => [...prev, ...next]);
      composerRef.current?.focus();
      // Load thumbnails for pasted image files.
      for (const item of next) {
        if (!item.mime.startsWith("image/") || item.size > MAX_PREVIEW_BYTES || !item.path) continue;
        invoke<string>("read_local_file_base64", { path: item.path })
          .then((b64) =>
            setPending((prev) =>
              prev.map((p) => (p.key === item.key ? { ...p, previewUrl: `data:${item.mime};base64,${b64}` } : p))
            )
          )
          .catch(() => {});
      }
    },
    [pushToast]
  );

  const removePending = (key: string) => {
    setPending((prev) => {
      const item = prev.find((p) => p.key === key);
      if (item) revokePreview(item);
      return prev.filter((p) => p.key !== key);
    });
  };

  /** Handle a paste; returns true when it was a file/image paste. */
  const handlePasteData = useCallback(
    (data: DataTransfer | null, preventDefault: () => void): boolean => {
      if (!data) return false;
      const files = Array.from(data.files || []);
      if (files.length > 0) {
        preventDefault();
        addPendingFiles(files);
        return true;
      }
      if (!data.getData("text/plain")) {
        // Files copied in Explorer (Ctrl+C) are not exposed to the webview: ask the app.
        preventDefault();
        invoke<LocalFileDto[]>("read_clipboard_files")
          .then((list) => {
            if (list.length) addPendingPaths(list);
          })
          .catch((err) => pushToast(`クリップボードの読み取りに失敗: ${String(err)}`, "error"));
        return true;
      }
      return false;
    },
    [addPendingFiles, addPendingPaths, pushToast]
  );

  const sendPending = async (rawCaption: string) => {
    if (uploading) return;
    if (rawCaption.length > MAX_MESSAGE_CHARS) {
      pushToast(`メッセージが長すぎます（最大 ${MAX_MESSAGE_CHARS} 文字）`, "error");
      return;
    }
    const items = pending;
    const scope = viewToScope(activeView);
    let caption = encodeMentions(rawCaption, encodeCandidates);
    let reply = replyTo;
    setPending([]);
    setDraft("");
    setReplyTo(null);
    setMentionState(null);
    stopTyping();

    const failed: PendingAttachment[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      setUploading({ name: item.name, index: i + 1, total: items.length });
      try {
        const common = { scope, caption, replyTo: reply ? reply.id : null };
        const sent = item.path
          ? await invoke<MessageDto>("send_file_path", { ...common, path: item.path })
          : await invoke<MessageDto>("send_file_base64", {
              ...common,
              fileName: item.name,
              mimeType: item.mime,
              dataBase64: await fileToBase64(item.file as File),
            });
        // Caption and reply only apply to the first file.
        caption = "";
        reply = null;
        revokePreview(item);
        markNew(sent.id);
        setMessages((prev) => (prev.some((m) => m.id === sent.id) ? prev : [...prev, sent]));
      } catch (err) {
        failed.push(item);
        pushToast(`${item.name} の送信に失敗しました: ${String(err)}`, "error");
      }
    }
    setUploading(null);
    if (failed.length) {
      // Keep failed files (and the unsent caption) so nothing is lost.
      setPending((prev) => [...failed, ...prev]);
      if (caption) setDraft((cur) => (cur ? cur : rawCaption));
      const unsentReply = reply;
      if (unsentReply) setReplyTo((cur) => cur ?? unsentReply);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (pending.length > 0) {
      await sendPending(text);
      return;
    }
    if (!text) return;
    if (text.length > MAX_MESSAGE_CHARS) {
      pushToast(`メッセージが長すぎます（最大 ${MAX_MESSAGE_CHARS} 文字）`, "error");
      return;
    }
    const currentReply = replyTo;
    setDraft("");
    setReplyTo(null);
    setMentionState(null);
    stopTyping();

    try {
      const sent = await invoke<MessageDto>("send_chat_message", {
        scope: viewToScope(activeView),
        content: encodeMentions(text, encodeCandidates),
        replyTo: currentReply ? currentReply.id : null,
      });
      markNew(sent.id);
      setMessages((prev) => (prev.some((m) => m.id === sent.id) ? prev : [...prev, sent]));
    } catch (err) {
      // Keep what the user typed so nothing is lost.
      setDraft((cur) => (cur ? cur : text));
      setReplyTo((cur) => cur ?? currentReply);
      pushToast(`送信エラー: ${String(err)}`, "error");
    }
  };

  const handleToggleReaction = useCallback(
    async (msg: MessageDto, emoji: string) => {
      const self = selfPeerIdRef.current;
      const already = (reactionsRef.current[msg.id]?.[emoji] || []).includes(self);
      const added = !already;
      setReactions((prev) => applyReaction(prev, msg.id, emoji, self, added));
      try {
        await invoke("send_reaction", { scope: viewToScope(activeViewRef.current), messageId: msg.id, emoji, added });
      } catch {
        // peers may be offline; the local reaction is still stored
      }
    },
    []
  );

  const handleReply = useCallback((msg: MessageDto) => {
    setReplyTo(msg);
    setEditingId(null);
    composerRef.current?.focus();
  }, []);

  const handleStartEdit = useCallback((msg: MessageDto) => setEditingId(msg.id), []);
  const handleCancelEdit = useCallback(() => {
    setEditingId(null);
    composerRef.current?.focus();
  }, []);

  const handleSaveEdit = useCallback(
    async (msg: MessageDto, content: string) => {
      const trimmed = encodeMentions(content.trim(), encodeCandidatesRef.current);
      setEditingId(null);
      composerRef.current?.focus();
      if (!trimmed || trimmed === msg.content) return;
      try {
        const editedAt = await invoke<number>("edit_message", {
          scope: msg.scope,
          messageId: msg.id,
          content: trimmed,
        });
        setMessages((prev) =>
          prev.map((m) => (m.id === msg.id ? { ...m, content: trimmed, edited_at_ms: editedAt } : m))
        );
      } catch (err) {
        pushToast(`編集エラー: ${String(err)}`, "error");
      }
    },
    [pushToast]
  );

  const handleDelete = useCallback(
    async (msg: MessageDto) => {
      try {
        await invoke("delete_message", { scope: msg.scope, messageId: msg.id });
        setMessages((prev) => prev.filter((m) => m.id !== msg.id));
        setReplyTo((cur) => (cur?.id === msg.id ? null : cur));
        pushToast("メッセージを削除しました", "success");
      } catch (err) {
        pushToast(`削除エラー: ${String(err)}`, "error");
      }
    },
    [pushToast]
  );

  const handleCopy = useCallback(
    (text: string) => {
      navigator.clipboard
        ?.writeText(text)
        .then(() => pushToast("コピーしました", "success"))
        .catch(() => pushToast("コピーに失敗しました", "error"));
    },
    [pushToast]
  );

  const openDownloads = useCallback(() => {
    invoke("open_downloads_folder").catch((err) => pushToast(String(err), "error"));
  }, [pushToast]);

  const handleAttachmentSaved = useCallback(
    (path: string) => {
      pushToast(`保存しました: ${path}`, "success", { label: "フォルダを開く", onClick: openDownloads });
    },
    [pushToast, openDownloads]
  );

  const handleAttachmentError = useCallback((m: string) => pushToast(m, "error"), [pushToast]);
  const handleImageClick = useCallback((url: string, name: string) => setLightboxImage({ url, name }), []);

  const handleJoinVoice = async (channelId: string) => {
    if (joiningVoice) return;
    setJoiningVoice(true);
    try {
      if (!voiceEngineRef.current) voiceEngineRef.current = new VoiceEngine();
      const engine = voiceEngineRef.current;
      engine.muted = micMuted;
      engine.setDeafened(speakerDeafened);
      engine.setVolume(settings.outputVolume);

      await engine.start(
        settings,
        (sampleRate, pcmBase64) => {
          invoke("send_voice_frame", { sampleRate, pcmBase64 }).catch(() => {});
        },
        (level) => setSelfSpeaking(level > 8)
      );

      await invoke("join_voice", { channelId });
      setVoiceChannel(channelId);
      pushToast("ボイス通話に接続しました", "success");
    } catch (err) {
      voiceEngineRef.current?.stop();
      setSelfSpeaking(false);
      pushToast(`マイク取得または通話接続に失敗しました: ${String(err)}`, "error");
    } finally {
      setJoiningVoice(false);
    }
  };

  const handleLeaveVoice = async () => {
    voiceEngineRef.current?.stop();
    setSelfSpeaking(false);
    setVoiceChannel(null);
    lastAudioAtRef.current.clear();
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

  const handleCreateGroup = async (name: string, members: string[]) => {
    try {
      const g = await invoke<GroupDto>("create_group", { name, members });
      setGroups((prev) => (prev.some((x) => x.id === g.id) ? prev : [...prev, g]));
      setActiveView({ kind: "group", group_id: g.id });
      pushToast(`グループ「${g.name}」を作成しました`, "success");
    } catch (err) {
      pushToast(`グループ作成エラー: ${String(err)}`, "error");
      throw err;
    }
  };

  const handleUpdateGroup = async (groupId: string, name: string, members: string[]) => {
    try {
      const g = await invoke<GroupDto>("update_group", { groupId, name, members });
      setGroups((prev) => prev.map((x) => (x.id === g.id ? g : x)));
      pushToast("グループを更新しました", "success");
    } catch (err) {
      pushToast(`グループ更新エラー: ${String(err)}`, "error");
      throw err;
    }
  };

  const handleLeaveGroup = async (groupId: string) => {
    try {
      await invoke("leave_group", { groupId });
      setGroups((prev) => prev.filter((g) => g.id !== groupId));
      setActiveView({ kind: "broadcast" });
      pushToast("グループから退出しました", "info");
    } catch (err) {
      pushToast(`退出エラー: ${String(err)}`, "error");
      throw err;
    }
  };

  const handleSaveDisplayName = async (name: string) => {
    try {
      const applied = await invoke<string>("set_display_name", { name });
      setDisplayName(applied);
      pushToast(`表示名を「${applied}」に変更しました`, "success");
    } catch (err) {
      pushToast(`表示名の変更に失敗しました: ${String(err)}`, "error");
    }
  };

  const handleClearHistory = async () => {
    try {
      await invoke("clear_chat_history");
      setMessages([]);
      setReactions({});
      pushToast("ローカルのチャット履歴と添付ファイルを削除しました", "success");
    } catch (err) {
      pushToast(`履歴削除エラー: ${String(err)}`, "error");
    }
  };

  const handleAutoReconnect = async () => {
    try {
      await invoke("auto_connect_wifi");
    } catch (err) {
      pushToast(`再接続エラー: ${String(err)}`, "error");
    }
  };

  const handleDisconnectWifi = async () => {
    try {
      await invoke("disconnect_wifi_direct");
      pushToast("Wi-Fi Direct を切断しました", "info");
    } catch (err) {
      pushToast(`切断エラー: ${String(err)}`, "error");
    }
  };

  const handleQuitApp = () => {
    invoke("quit_app").catch(() => {});
  };

  const handleScanRooms = async () => {
    setScanningRooms(true);
    try {
      setNearbyRooms(await invoke<RoomDto[]>("scan_nearby_rooms"));
    } catch (err) {
      pushToast(`スキャンエラー: ${String(err)}`, "error");
    } finally {
      setScanningRooms(false);
    }
  };

  const handleJoinRoom = async (ssid: string) => {
    try {
      await invoke("join_open_room", { ssid });
      pushToast(`${ssid} へ接続を開始しました`, "info");
    } catch (err) {
      pushToast(`接続エラー: ${String(err)}`, "error");
    }
  };

  const handleManualConnect = async () => {
    const addr = manualAddr.trim();
    if (!addr || connectingManual) return;
    setConnectingManual(true);
    try {
      await invoke("connect_manual_addr", { addr });
      setShowManualModal(false);
      pushToast(`${addr} へ接続しました`, "success");
    } catch (err) {
      pushToast(`接続エラー: ${String(err)}`, "error");
    } finally {
      setConnectingManual(false);
    }
  };

  // ---------- Global keyboard shortcuts ----------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (e.key === "Escape" && lightboxImage) {
        setLightboxImage(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxImage]);

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (mentionState && mentionOptions.length > 0) {
      const n = mentionOptions.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : n - 1;
        setMentionState((st) => (st ? { ...st, index: (Math.min(st.index, n - 1) + step) % n } : st));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applyMention(mentionOptions[Math.min(mentionState.index, n - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionState(null);
        return;
      }
    }
    if (e.key === "Enter") {
      const wantsSend = settings.enterToSend ? !e.shiftKey : e.ctrlKey || e.metaKey;
      if (wantsSend) {
        e.preventDefault();
        handleSend();
      }
      return;
    }
    if (e.key === "Escape") {
      if (replyTo) {
        e.preventDefault();
        setReplyTo(null);
      } else if (pending.length) {
        e.preventDefault();
        pending.forEach(revokePreview);
        setPending([]);
      }
      return;
    }
    if (e.key === "ArrowUp" && !draft) {
      const lastOwn = [...viewMessages].reverse().find((m) => m.sender_id === selfPeerId && m.content);
      if (lastOwn) {
        e.preventDefault();
        setEditingId(lastOwn.id);
      }
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    handlePasteData(e.clipboardData, () => e.preventDefault());
  };

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  const canCompose = activePeerOnline && (activeView.kind !== "group" || activeGroup !== null);

  // Ctrl+V anywhere in the window (not just the composer) attaches images/files.
  const windowPasteRef = useRef<(e: ClipboardEvent) => void>(() => {});
  windowPasteRef.current = (e: ClipboardEvent) => {
    if (isEditableTarget(e.target) || !canCompose || showSettingsModal || groupModal.open || showManualModal) {
      return;
    }
    handlePasteData(e.clipboardData, () => e.preventDefault());
  };
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => windowPasteRef.current(e);
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);
  const wifiOk = wifiStatus.state === "hosting" || wifiStatus.state === "joined";

  return (
    <div
      className={`flex h-screen w-screen bg-dc-bg text-dc-text overflow-hidden font-sans relative ${
        settings.reduceMotion ? "reduce-motion" : ""
      }`}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setIsDraggingFile(true);
      }}
      onDragOver={(e) => {
        if (hasFiles(e)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setIsDraggingFile(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setIsDraggingFile(false);
        if (!canCompose) {
          pushToast("このチャンネルには今は送信できません", "error");
          return;
        }
        if (e.dataTransfer.files?.length) addPendingFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {/* Drag & Drop overlay */}
      {isDraggingFile && (
        <div className="fixed inset-0 z-40 bg-dc-blurple/25 backdrop-blur-sm border-4 border-dashed border-dc-blurple flex items-center justify-center pointer-events-none animate-fade-in">
          <div className="bg-dc-rail px-8 py-6 rounded-2xl shadow-2xl text-center animate-modal-in">
            <Upload className="w-12 h-12 text-dc-blurple mx-auto mb-2 animate-drop-pulse" />
            <div className="text-lg font-bold text-white">
              ここにドロップして「{activeHeader.title}」へ送信
            </div>
            <div className="text-xs text-dc-muted mt-1">画像・動画・その他ファイル対応（最大 50MB）</div>
          </div>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            addPendingFiles(Array.from(e.target.files));
            e.target.value = "";
          }
        }}
      />

      {/* 1. Server / mode rail */}
      <div className="w-[72px] bg-dc-rail flex flex-col items-center py-3 gap-2.5 shrink-0 border-r border-black/20">
        <RailButton
          active={activeView.kind === "broadcast"}
          title="DirectCord オープン空間（パスワード不要）"
          onClick={() => setActiveView({ kind: "broadcast" })}
          badge={unreadCounts["broadcast"]}
        >
          <Radio className="w-6 h-6" />
        </RailButton>

        <div className="w-8 h-[2px] bg-white/10 rounded-full" />

        <RailButton
          title="グループチャットを作成"
          onClick={() => setGroupModal({ open: true, group: null })}
          tone="green"
        >
          <Plus className="w-6 h-6 transition-transform duration-200 group-hover:rotate-90" />
        </RailButton>

        <RailButton title="Wi-Fi Direct を再スキャン＆自動接続" onClick={handleAutoReconnect}>
          <RefreshCw
            className={`w-5 h-5 ${wifiStatus.state === "connecting" ? "animate-spin text-dc-yellow" : ""}`}
          />
        </RailButton>

        <div className="mt-auto flex flex-col gap-2.5 items-center">
          <RailButton
            active={showDiagPanel}
            title="接続ログ・周辺ルーム診断パネル"
            onClick={() => setShowDiagPanel((v) => !v)}
          >
            <Terminal className="w-5 h-5" />
          </RailButton>
          <RailButton title="手動IP接続（LAN / ループバックテスト用）" onClick={() => setShowManualModal(true)}>
            <LinkIcon className="w-5 h-5" />
          </RailButton>
        </div>
      </div>

      {/* 2. Channel, voice & DM sidebar */}
      <div className="w-60 bg-dc-sidebar flex flex-col shrink-0">
        <div className="h-14 px-4 flex flex-col justify-center border-b border-black/25 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="font-bold text-[15px] text-white tracking-tight">DirectCord</span>
            <span
              className={`inline-flex items-center gap-1.5 text-[11px] px-1.5 py-0.5 rounded font-medium transition-colors duration-300 ${
                wifiOk
                  ? "bg-dc-green/20 text-dc-green"
                  : wifiStatus.state === "connecting"
                  ? "bg-dc-yellow/20 text-dc-yellow"
                  : "bg-dc-red/20 text-dc-red"
              }`}
            >
              <span className="relative flex w-2 h-2">
                {wifiStatus.state === "connecting" && (
                  <span className="absolute inline-flex h-full w-full rounded-full bg-dc-yellow opacity-75 animate-ping" />
                )}
                <span
                  className={`relative inline-flex rounded-full w-2 h-2 ${
                    wifiOk ? "bg-dc-green" : wifiStatus.state === "connecting" ? "bg-dc-yellow" : "bg-dc-red"
                  }`}
                />
              </span>
              {wifiStatus.state === "error" ? <WifiOff className="w-3 h-3" /> : <Wifi className="w-3 h-3" />}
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
          {/* Text channels */}
          <div>
            <SectionHeader
              label="テキストチャンネル"
              action={{ title: "グループを作成", onClick: () => setGroupModal({ open: true, group: null }) }}
            />
            <ChannelButton
              selected={activeView.kind === "broadcast"}
              onClick={() => setActiveView({ kind: "broadcast" })}
              icon={<Radio className="w-4 h-4 text-dc-green shrink-0" />}
              label="全体（全員ブロードキャスト）"
              unread={unreadCounts["broadcast"]}
            />
            {groups.map((g) => (
              <ChannelButton
                key={g.id}
                selected={activeView.kind === "group" && activeView.group_id === g.id}
                onClick={() => setActiveView({ kind: "group", group_id: g.id })}
                icon={<Hash className="w-4 h-4 shrink-0 opacity-75" />}
                label={g.name}
                unread={unreadCounts[`group:${g.id}`]}
                onSettings={() => setGroupModal({ open: true, group: g })}
              />
            ))}
          </div>

          {/* Voice channel */}
          <div>
            <SectionHeader label="ボイスチャンネル" />
            <button
              onClick={() =>
                voiceChannel === "voice-general" ? handleLeaveVoice() : handleJoinVoice("voice-general")
              }
              disabled={joiningVoice}
              className={`w-full flex items-center justify-between px-2 py-1.5 rounded-md text-sm transition-colors ${
                voiceChannel === "voice-general"
                  ? "bg-dc-green/20 text-white font-medium"
                  : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
              }`}
            >
              <span className="flex items-center gap-2 truncate">
                {joiningVoice ? (
                  <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
                ) : (
                  <Volume2
                    className={`w-4 h-4 shrink-0 ${voiceChannel === "voice-general" ? "text-dc-green" : "opacity-75"}`}
                  />
                )}
                <span className="truncate">雑談ボイス（全員通話）</span>
              </span>
              {generalVoiceMembers.length > 0 && (
                <span className="text-[11px] text-dc-green font-mono">{generalVoiceMembers.length}</span>
              )}
            </button>

            {generalVoiceMembers.length > 0 && (
              <div className="pl-6 pr-2 mt-1 space-y-1">
                {generalVoiceMembers.map((vm) => {
                  const speaking = vm.isSelf ? selfSpeaking && !micMuted : speakingPeers.includes(vm.id);
                  return (
                    <div key={vm.id} className="flex items-center gap-2 text-xs text-dc-text animate-msg-in">
                      <span
                        className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white transition-shadow ${
                          speaking ? "ring-2 ring-dc-green animate-speaking" : ""
                        }`}
                        style={{ backgroundColor: avatarColor(vm.id, vm.isSelf ? settings.customAvatarColor : null) }}
                      >
                        {initial(vm.name)}
                      </span>
                      <span className={`truncate ${speaking ? "text-white" : ""}`}>{vm.name}</span>
                      {vm.isSelf && micMuted && <MicOff className="w-3 h-3 text-dc-red shrink-0" />}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Direct messages */}
          <div>
            <SectionHeader label="ダイレクトメッセージ (1対1)" />
            {dmPeers.length === 0 ? (
              <div className="px-2 py-2 text-xs text-dc-muted/70">近くのPCが接続されるとここに表示されます</div>
            ) : (
              dmPeers.map((p) => {
                const isSelected = activeView.kind === "direct" && activeView.peer_id === p.peer_id;
                const unread = unreadCounts[`direct:${p.peer_id}`] || 0;
                return (
                  <button
                    key={p.peer_id}
                    onClick={() => setActiveView({ kind: "direct", peer_id: p.peer_id })}
                    className={`w-full flex items-center justify-between px-2 py-1.5 mt-0.5 rounded-md text-sm transition-colors ${
                      isSelected
                        ? "bg-dc-active text-white font-medium"
                        : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
                    } ${p.online ? "" : "opacity-60 hover:opacity-100"}`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <Avatar id={p.peer_id} name={p.name} size="w-7 h-7 text-xs" online={p.online} ringClass="border-dc-sidebar" />
                      <span className="truncate">{p.name}</span>
                    </span>
                    <UnreadBadge count={unread} />
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Active voice connection bar */}
        {voiceChannel && (
          <div className="bg-[#1e1f22] px-3 py-2 border-t border-white/10 flex items-center justify-between animate-slide-up">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-dc-green flex items-center gap-1">
                <span className="relative flex w-2 h-2 mr-0.5">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-dc-green opacity-75 animate-ping" />
                  <span className="relative inline-flex rounded-full w-2 h-2 bg-dc-green" />
                </span>
                音声接続済み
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

        {/* Self profile & audio controls */}
        <div className="h-[56px] bg-dc-panel px-2.5 flex items-center justify-between border-t border-black/20">
          <button
            onClick={() => setShowSettingsModal(true)}
            className="flex items-center gap-2 min-w-0 rounded-md px-1 py-1 hover:bg-dc-hover transition-colors text-left"
            title="プロフィール設定"
          >
            <div className="relative shrink-0">
              <div
                className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold text-white transition-shadow ${
                  selfSpeaking && !micMuted ? "ring-2 ring-dc-green animate-speaking" : ""
                }`}
                style={{ backgroundColor: avatarColor(selfPeerId, settings.customAvatarColor) }}
              >
                {initial(displayName)}
              </div>
              <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-dc-green border-2 border-dc-panel" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white truncate leading-tight">{displayName}</div>
              <div className="text-[11px] text-dc-muted font-mono leading-tight">#{selfShortId}</div>
            </div>
          </button>

          <div className="flex items-center gap-0.5 shrink-0">
            <IconButton
              title={micMuted ? "マイクのミュートを解除" : "マイクをミュート"}
              onClick={toggleMute}
              danger={micMuted}
            >
              {micMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </IconButton>
            <IconButton
              title={speakerDeafened ? "スピーカーミュートを解除" : "スピーカーをミュート"}
              onClick={toggleDeafen}
              danger={speakerDeafened}
            >
              {speakerDeafened ? <HeadphoneOff className="w-4 h-4" /> : <Headphones className="w-4 h-4" />}
            </IconButton>
            <IconButton title="ユーザー設定" onClick={() => setShowSettingsModal(true)}>
              <Settings className="w-4 h-4 transition-transform duration-500 hover:rotate-90" />
            </IconButton>
          </div>
        </div>
      </div>

      {/* 3. Center chat area */}
      <div className="flex-1 flex flex-col min-w-0 bg-dc-bg">
        {/* Chat header */}
        <div className="h-14 px-5 flex items-center justify-between gap-3 border-b border-black/25 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0" key={curKey}>
            <span className="animate-fade-in">{activeHeader.icon}</span>
            <span className="font-bold text-white text-[15px] truncate animate-fade-in">{activeHeader.title}</span>
            {activeView.kind === "direct" && (
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${activePeerOnline ? "bg-dc-green" : "bg-dc-muted"}`}
                title={activePeerOnline ? "オンライン" : "オフライン"}
              />
            )}
            <span className="text-xs text-dc-muted hidden lg:inline truncate border-l border-white/10 pl-2.5">
              {activeHeader.subtitle}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {activeGroup && (
              <IconButton title="グループ設定" onClick={() => setGroupModal({ open: true, group: activeGroup })}>
                <Users className="w-4 h-4" />
              </IconButton>
            )}
            {activeView.kind === "direct" && (
              <DmCallButton
                inCall={voiceChannel === dmVoiceChannelId(selfPeerId, activeView.peer_id)}
                disabled={!activePeerOnline || joiningVoice}
                onClick={() => {
                  const ch = dmVoiceChannelId(selfPeerId, activeView.peer_id);
                  if (voiceChannel === ch) handleLeaveVoice();
                  else handleJoinVoice(ch);
                }}
              />
            )}

            <div className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-dc-muted absolute left-2.5 pointer-events-none" />
              <input
                ref={searchRef}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearchQuery("");
                    searchRef.current?.blur();
                  }
                }}
                placeholder="検索 (Ctrl+F)"
                className="w-36 focus:w-56 transition-all duration-200 bg-dc-rail text-xs text-white placeholder-dc-muted pl-7 pr-12 py-1.5 rounded-md outline-none focus:ring-1 focus:ring-dc-blurple/60"
              />
              {searchQuery && (
                <>
                  <span className="absolute right-6 text-[10px] text-dc-muted font-mono animate-fade-in">
                    {visibleMessages.length}
                  </span>
                  <button
                    onClick={() => setSearchQuery("")}
                    className="absolute right-2 text-dc-muted hover:text-white"
                    aria-label="検索をクリア"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Messages feed */}
        <div className="relative flex-1 min-h-0">
          <div
            ref={feedRef}
            onScroll={handleFeedScroll}
            className="h-full overflow-y-auto px-5 py-4 select-text"
          >
            {!loaded ? (
              <FeedSkeleton />
            ) : visibleMessages.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center text-dc-muted animate-fade-in" key={`empty-${curKey}`}>
                <div className="w-16 h-16 rounded-full bg-dc-sidebar flex items-center justify-center mb-3 animate-pop">
                  {searchQuery ? <Search className="w-6 h-6" /> : activeHeader.icon}
                </div>
                <h2 className="text-xl font-bold text-white mb-1">
                  {searchQuery ? "一致するメッセージがありません" : `${activeHeader.title} へようこそ`}
                </h2>
                <p className="text-sm max-w-md">
                  {searchQuery
                    ? "検索キーワードを変更してみてください。"
                    : "テキスト・Markdown・@メンション・画像/動画/ファイルの添付（ドラッグ＆ドロップ、Ctrl+V での貼り付け）に対応しています。"}
                </p>
              </div>
            ) : (
              <MentionContext.Provider value={mentionInfo}>
              <div className="space-y-0.5 pb-1">
                {visibleMessages.map((msg, idx) => {
                  const prev = idx > 0 ? visibleMessages[idx - 1] : null;
                  const newDay = !prev || dayKey(prev.timestamp_ms) !== dayKey(msg.timestamp_ms);
                  const compact =
                    settings.compactMode ||
                    (!newDay &&
                      !msg.reply_to &&
                      prev !== null &&
                      prev.sender_id === msg.sender_id &&
                      msg.timestamp_ms - prev.timestamp_ms < 5 * 60 * 1000);
                  return (
                    <React.Fragment key={msg.id}>
                      {newDay && <DaySeparator label={dayLabel(msg.timestamp_ms)} />}
                      <MessageItem
                        msg={msg}
                        compact={compact}
                        selfPeerId={selfPeerId}
                        selfAvatarColor={settings.customAvatarColor}
                        repliedMsg={msg.reply_to ? messageById.get(msg.reply_to) : null}
                        reactions={reactions[msg.id]}
                        peerNames={peerNames}
                        textSizeClass={textSizeClass}
                        highlight={searchTerm}
                        isNew={newIdsRef.current.has(msg.id)}
                        isFlashing={flashId === msg.id}
                        isEditing={editingId === msg.id}
                        onReact={handleToggleReaction}
                        onReply={handleReply}
                        onStartEdit={handleStartEdit}
                        onCancelEdit={handleCancelEdit}
                        onSaveEdit={handleSaveEdit}
                        onDelete={handleDelete}
                        onJumpTo={jumpToMessage}
                        onImageClick={handleImageClick}
                        onSaved={handleAttachmentSaved}
                        onError={handleAttachmentError}
                        onCopy={handleCopy}
                      />
                    </React.Fragment>
                  );
                })}
              </div>
              </MentionContext.Provider>
            )}
          </div>

          {/* Jump-to-latest pill */}
          {!atBottom && visibleMessages.length > 0 && (
            <button
              onClick={() => scrollToBottom(!settings.reduceMotion)}
              className={`absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full shadow-lg text-xs font-semibold animate-slide-up transition-colors ${
                newBelow > 0 ? "bg-dc-blurple hover:bg-dc-blurpleHover text-white" : "bg-dc-rail hover:bg-dc-hover text-dc-text"
              }`}
            >
              <ArrowDown className="w-3.5 h-3.5" />
              {newBelow > 0 ? `新着メッセージ ${newBelow}件` : "最新へ移動"}
            </button>
          )}
        </div>

        {/* Diagnostic log & nearby rooms drawer */}
        {showDiagPanel && (
          <div className="h-52 bg-dc-rail border-t border-white/10 flex flex-col shrink-0 animate-slide-up">
            <div className="px-4 py-1.5 bg-dc-panel flex items-center justify-between text-xs border-b border-black/30">
              <div className="flex items-center gap-2 font-semibold text-white">
                <Terminal className="w-3.5 h-3.5 text-dc-blurple" />
                <span>接続ログ・周辺ルーム診断</span>
                <span className="text-dc-muted font-mono">({listenAddr})</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleCopy(logs.map((l) => `[${formatLogTime(l.timestamp_ms)}] ${l.message}`).join("\n"))}
                  className="px-2 py-0.5 rounded bg-dc-hover hover:bg-dc-active text-dc-text text-[11px] inline-flex items-center gap-1"
                >
                  <Copy className="w-3 h-3" /> ログをコピー
                </button>
                <button
                  onClick={handleDisconnectWifi}
                  className="px-2 py-0.5 rounded bg-dc-hover hover:bg-dc-red text-dc-text hover:text-white text-[11px] inline-flex items-center gap-1 transition-colors"
                  title="ホスト停止・接続解除し、元のWi-Fiへ戻します"
                >
                  <WifiOff className="w-3 h-3" /> 切断
                </button>
                <button
                  onClick={handleScanRooms}
                  disabled={scanningRooms}
                  className="px-2 py-0.5 rounded bg-dc-blurple hover:bg-dc-blurpleHover disabled:opacity-50 text-white text-[11px] inline-flex items-center gap-1"
                >
                  {scanningRooms && <Loader2 className="w-3 h-3 animate-spin" />}
                  {scanningRooms ? "スキャン中..." : "周辺空間をスキャン"}
                </button>
                <button onClick={() => setShowDiagPanel(false)} className="text-dc-muted hover:text-white" aria-label="閉じる">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 flex min-h-0">
              <div className="flex-1 overflow-y-auto p-2.5 font-mono text-[11px] space-y-1 select-text border-r border-white/10">
                {logs.map((entry, idx) => (
                  <div key={idx} className={`break-all ${logTone(entry.message)}`}>
                    <span className="text-dc-muted mr-2">[{formatLogTime(entry.timestamp_ms)}]</span>
                    <span>{entry.message}</span>
                  </div>
                ))}
                <div ref={logBottomRef} />
              </div>

              <div className="w-60 overflow-y-auto p-2.5 space-y-1.5">
                <div className="text-[11px] font-semibold text-dc-muted">検出された周辺空間 ({nearbyRooms.length})</div>
                {nearbyRooms.length === 0 ? (
                  <div className="text-[11px] text-dc-muted/70">「周辺空間をスキャン」で周囲のホスト一覧を表示</div>
                ) : (
                  nearbyRooms.map((r) => (
                    <div key={r.ssid} className="p-2 rounded bg-dc-sidebar flex items-center justify-between gap-2 animate-msg-in">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-white truncate">{r.room_name}</div>
                        <div className="text-[10px] text-dc-muted font-mono truncate">{r.ssid}</div>
                      </div>
                      {r.is_open && (
                        <button
                          onClick={() => handleJoinRoom(r.ssid)}
                          className="px-2 py-1 rounded bg-dc-green hover:brightness-110 text-white text-[11px] shrink-0 transition"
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

        {/* Typing / upload status */}
        <div className="h-5 px-5 text-xs text-dc-muted flex items-center">
          {uploading ? (
            <span className="text-dc-blurple font-medium inline-flex items-center gap-1.5 animate-fade-in">
              <Loader2 className="w-3 h-3 animate-spin" />
              {uploading.name} を送信中...
              {uploading.total > 1 && ` (${uploading.index}/${uploading.total})`}
            </span>
          ) : typingHere.length > 0 ? (
            <span className="inline-flex items-center gap-1.5 animate-fade-in">
              <TypingDots />
              <span>
                <strong className="text-dc-text">
                  {typingHere.length > 3 ? `${typingHere.length}人` : typingHere.join(", ")}
                </strong>{" "}
                が入力中...
              </span>
            </span>
          ) : null}
        </div>

        {/* Pending attachments (pasted / dropped / picked), sent together with the message */}
        {pending.length > 0 && canCompose && (
          <div
            className={`mx-4 px-3 pt-3 pb-2 bg-dc-input border-b border-black/20 flex gap-3 overflow-x-auto animate-slide-up ${
              replyTo ? "" : "rounded-t-lg"
            }`}
          >
            {pending.map((p) => (
              <div
                key={p.key}
                className="relative w-32 shrink-0 rounded-lg bg-dc-sidebar border border-white/10 p-1.5 mt-1 animate-pop"
                title={p.path ?? p.name}
              >
                {p.previewUrl ? (
                  <img
                    src={p.previewUrl}
                    alt={p.name}
                    className="w-full h-20 object-cover rounded cursor-zoom-in"
                    onClick={() => setLightboxImage({ url: p.previewUrl as string, name: p.name })}
                  />
                ) : (
                  <div className="w-full h-20 rounded bg-dc-rail flex flex-col items-center justify-center text-dc-muted">
                    <FileText className="w-7 h-7" />
                    <span className="text-[10px] mt-1 uppercase font-mono">
                      {p.name.includes(".") ? p.name.split(".").pop() : "file"}
                    </span>
                  </div>
                )}
                <div className="text-[11px] text-dc-text truncate mt-1">{p.name}</div>
                <div className="text-[10px] text-dc-muted">{formatSize(p.size)}</div>
                <button
                  onClick={() => removePending(p.key)}
                  disabled={!!uploading}
                  className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-dc-red text-white flex items-center justify-center shadow-lg hover:scale-110 transition-transform disabled:opacity-40"
                  aria-label={`${p.name} を取り消す`}
                  title="添付を取り消す"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
            <div className="self-center text-[11px] text-dc-muted shrink-0 pl-1 leading-relaxed">
              Enterで送信
              <br />
              Escで全て取消
            </div>
          </div>
        )}

        {/* Reply banner */}
        {replyTo && (
          <div
            className={`mx-4 px-3 py-1.5 ${
              pending.length > 0 ? "" : "rounded-t-lg"
            } bg-dc-sidebar border-x border-t border-white/10 flex items-center justify-between text-xs text-dc-muted animate-slide-up`}
          >
            <span className="truncate">
              <strong className="text-white">{replyTo.sender_name}</strong> への返信: {messagePreview(replyTo)}
            </span>
            <button onClick={() => setReplyTo(null)} className="hover:text-white ml-2" aria-label="返信をキャンセル">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Composer */}
        <div className="px-4 pb-5 pt-0.5 shrink-0">
          {!canCompose ? (
            <div className="rounded-lg bg-dc-input/60 px-4 py-3 text-sm text-dc-muted flex items-center gap-2 animate-fade-in">
              <WifiOff className="w-4 h-4 shrink-0" />
              {activeView.kind === "direct"
                ? `${activeHeader.title} はオフラインです。再接続すると送信できます。`
                : "このグループには参加していません。"}
            </div>
          ) : (
            <div
              className={`relative bg-dc-input flex items-end px-3 py-2 gap-2 transition-shadow focus-within:ring-1 focus-within:ring-dc-blurple/40 ${
                replyTo || pending.length > 0 ? "rounded-b-lg" : "rounded-lg"
              }`}
            >
              {mentionState && mentionOptions.length > 0 && (
                <div
                  className="absolute left-0 right-0 bottom-full mb-2 z-20 bg-dc-sidebar border border-white/10 rounded-lg shadow-2xl py-1.5 animate-slide-up"
                  role="listbox"
                  aria-label="メンション候補"
                >
                  <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dc-muted">
                    メンション — ↑↓で選択 / Enter・Tabで決定
                  </div>
                  {mentionOptions.map((c, i) => {
                    const active = i === Math.min(mentionState.index, mentionOptions.length - 1);
                    const online = peers.some((p) => p.peer_id === c.id);
                    return (
                      <button
                        key={c.id}
                        role="option"
                        aria-selected={active}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyMention(c);
                        }}
                        onMouseEnter={() => setMentionState((st) => (st ? { ...st, index: i } : st))}
                        className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-sm text-left transition-colors ${
                          active ? "bg-dc-blurple/30 text-white" : "text-dc-text hover:bg-dc-hover"
                        }`}
                      >
                        {c.id === EVERYONE_ID ? (
                          <span className="w-6 h-6 rounded-full bg-dc-yellow/25 text-dc-yellow flex items-center justify-center shrink-0">
                            <AtSign className="w-3.5 h-3.5" />
                          </span>
                        ) : (
                          <Avatar
                            id={c.id}
                            name={c.name}
                            size="w-6 h-6 text-[10px]"
                            online={online}
                            ringClass="border-dc-sidebar"
                          />
                        )}
                        <span className="truncate font-medium">{c.name}</span>
                        <span className="ml-auto text-[11px] text-dc-muted shrink-0">
                          {c.id === EVERYONE_ID ? "このチャンネルの全員に通知" : `#${c.id.slice(0, 8)}`}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={!!uploading}
                title="画像・動画・ファイルを添付（ドラッグ＆ドロップ・貼り付けも可）"
                className="p-2 rounded-md hover:bg-dc-hover text-dc-muted hover:text-white transition-colors shrink-0 disabled:opacity-40"
              >
                <Paperclip className="w-5 h-5" />
              </button>
              <textarea
                ref={composerRef}
                rows={1}
                value={draft}
                onChange={(e) => handleDraftChange(e.target.value, e.target.selectionStart ?? undefined)}
                onBlur={() => window.setTimeout(() => setMentionState(null), 120)}
                onKeyDown={handleComposerKeyDown}
                onPaste={handlePaste}
                placeholder={`${activeHeader.title} にメッセージを送信${
                  settings.enterToSend ? "" : "（Ctrl+Enterで送信）"
                }`}
                className="flex-1 bg-transparent text-dc-text placeholder-dc-muted text-[15px] resize-none outline-none py-1.5 leading-6"
              />
              {draft.length > MAX_MESSAGE_CHARS - 1000 && (
                <span
                  className={`self-center text-[11px] font-mono shrink-0 ${
                    draft.length > MAX_MESSAGE_CHARS ? "text-dc-red" : "text-dc-muted"
                  }`}
                >
                  {MAX_MESSAGE_CHARS - draft.length}
                </span>
              )}
              <button
                onClick={handleSend}
                disabled={(!draft.trim() && pending.length === 0) || draft.length > MAX_MESSAGE_CHARS || !!uploading}
                className="p-2 rounded-md bg-dc-blurple hover:bg-dc-blurpleHover disabled:opacity-40 disabled:scale-95 text-white transition-all shrink-0 active:scale-90"
                title="送信"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 4. Online members sidebar */}
      <div className="w-56 bg-dc-sidebar border-l border-black/20 flex-col shrink-0 hidden md:flex">
        <div className="h-14 px-4 flex items-center gap-2 border-b border-black/25 text-xs font-semibold uppercase tracking-wider text-dc-muted">
          <Users className="w-4 h-4" />
          <span>オンライン — {peers.length + 1}</span>
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-1">
          <div className="flex items-center gap-2.5 px-2 py-1.5 rounded-md">
            <Avatar
              id={selfPeerId}
              name={displayName}
              color={settings.customAvatarColor}
              online
              ringClass="border-dc-sidebar"
            />
            <div className="min-w-0">
              <div className="text-sm font-medium text-white truncate">{displayName} (自分)</div>
              <div className="text-[11px] text-dc-muted font-mono">#{selfShortId}</div>
            </div>
          </div>

          {peers.map((p) => (
            <button
              key={p.peer_id}
              onClick={() => setActiveView({ kind: "direct", peer_id: p.peer_id })}
              title="クリックして1対1 DMを開く"
              className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-md hover:bg-dc-hover transition-colors text-left animate-msg-in"
            >
              <Avatar id={p.peer_id} name={p.display_name} online ringClass="border-dc-sidebar" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-dc-text truncate">{p.display_name}</div>
                <div className="text-[11px] text-dc-muted font-mono truncate">
                  {voicePeers[p.peer_id] ? "🔊 通話中" : `#${p.short_id}`}
                </div>
              </div>
            </button>
          ))}

          {peers.length === 0 && loaded && (
            <div className="flex flex-col items-center text-center px-3 py-8 text-dc-muted animate-fade-in">
              <div className="relative w-16 h-16 mb-3 flex items-center justify-center">
                <span className="absolute inset-0 rounded-full border-2 border-dc-blurple/60 animate-radar" />
                <span
                  className="absolute inset-0 rounded-full border-2 border-dc-blurple/60 animate-radar"
                  style={{ animationDelay: "1.2s" }}
                />
                <Wifi className="w-6 h-6 text-dc-blurple relative" />
              </div>
              <div className="text-xs font-medium text-dc-text">近くのPCを探しています…</div>
              <div className="text-[11px] mt-1 leading-relaxed">
                相手のPCでも DirectCord を起動してください。見つからない場合は左下の
                <Terminal className="w-3 h-3 inline mx-0.5" />
                から診断できます。
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Image lightbox */}
      {lightboxImage && (
        <div
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-6 cursor-zoom-out animate-fade-in"
        >
          <img
            src={lightboxImage.url}
            alt={lightboxImage.name}
            className="max-w-full max-h-[85vh] rounded-lg shadow-2xl animate-modal-in"
          />
          <div className="mt-3 flex items-center gap-3 text-xs text-dc-muted">
            <span>{lightboxImage.name}</span>
            <span className="opacity-60">Esc / クリックで閉じる</span>
          </div>
        </div>
      )}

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
        onQuitApp={handleQuitApp}
      />

      <GroupModal
        open={groupModal.open}
        group={groupModal.group}
        onClose={() => setGroupModal({ open: false, group: null })}
        peers={peers}
        selfPeerId={selfPeerId}
        knownNames={peerNames}
        onCreate={handleCreateGroup}
        onUpdate={handleUpdateGroup}
        onLeave={handleLeaveGroup}
      />

      <Modal
        open={showManualModal}
        onClose={() => setShowManualModal(false)}
        title="手動IP接続"
        description="通常はWi-Fi Directで自動接続されます。UDPが遮断される環境やローカルテスト時のみ使用します。"
        widthClass="max-w-sm"
        footer={
          <>
            <button
              onClick={() => setShowManualModal(false)}
              className="px-4 py-2 rounded-md text-sm text-dc-muted hover:text-white hover:underline"
            >
              閉じる
            </button>
            <button
              onClick={handleManualConnect}
              disabled={connectingManual}
              className="px-4 py-2 rounded-md text-sm font-medium bg-dc-blurple hover:bg-dc-blurpleHover disabled:opacity-50 text-white inline-flex items-center gap-1.5 transition-colors"
            >
              {connectingManual && <Loader2 className="w-4 h-4 animate-spin" />}
              接続
            </button>
          </>
        }
      >
        <input
          autoFocus
          value={manualAddr}
          onChange={(e) => setManualAddr(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleManualConnect();
          }}
          placeholder="192.168.137.1:45679"
          className="w-full px-3 py-2 rounded-md bg-dc-rail text-white font-mono text-sm outline-none focus:ring-2 focus:ring-dc-blurple"
        />
      </Modal>

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

// ---------- Helpers & small components ----------

function applyReaction(
  prev: ReactionsMap,
  messageId: string,
  emoji: string,
  peerId: string,
  added: boolean
): ReactionsMap {
  const msgMap = { ...(prev[messageId] || {}) };
  const set = new Set(msgMap[emoji] || []);
  if (added) set.add(peerId);
  else set.delete(peerId);
  if (set.size === 0) delete msgMap[emoji];
  else msgMap[emoji] = Array.from(set);
  return { ...prev, [messageId]: msgMap };
}

function logTone(message: string): string {
  if (/失敗|エラー|拒否|aborted|error/i.test(message)) return "text-[#f0787a]";
  if (/成功|確立|起動|完了/.test(message)) return "text-[#7ee2a8]";
  return "text-dc-text/90";
}

const UnreadBadge: React.FC<{ count?: number }> = ({ count }) =>
  count ? (
    <span
      key={count}
      className="bg-dc-red text-white text-[10px] font-bold min-w-[18px] h-[18px] px-1 rounded-full flex items-center justify-center animate-pop"
    >
      {count > 99 ? "99+" : count}
    </span>
  ) : null;

const RailButton: React.FC<{
  title: string;
  onClick: () => void;
  active?: boolean;
  tone?: "green";
  badge?: number;
  children: React.ReactNode;
}> = ({ title, onClick, active, tone, badge, children }) => (
  <div className="relative group flex items-center">
    <span
      className={`absolute -left-3 w-1 rounded-r-full bg-white transition-all duration-200 ${
        active ? "h-10" : "h-0 group-hover:h-5"
      }`}
    />
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      className={`w-12 h-12 flex items-center justify-center transition-all duration-200 active:translate-y-px ${
        active
          ? "bg-dc-blurple text-white rounded-2xl shadow-lg"
          : tone === "green"
          ? "bg-dc-bg text-dc-green hover:bg-dc-green hover:text-white rounded-3xl hover:rounded-2xl"
          : "bg-dc-bg text-dc-muted hover:bg-dc-blurple hover:text-white rounded-3xl hover:rounded-2xl"
      }`}
    >
      {children}
    </button>
    {badge ? (
      <span className="absolute -bottom-0.5 -right-0.5 pointer-events-none">
        <UnreadBadge count={badge} />
      </span>
    ) : null}
  </div>
);

const SectionHeader: React.FC<{
  label: string;
  action?: { title: string; onClick: () => void };
}> = ({ label, action }) => (
  <div className="flex items-center justify-between px-2 mb-1 text-[11px] font-semibold uppercase tracking-wider text-dc-muted">
    <span>{label}</span>
    {action && (
      <button onClick={action.onClick} className="hover:text-white transition-colors" title={action.title}>
        <Plus className="w-3.5 h-3.5" />
      </button>
    )}
  </div>
);

const ChannelButton: React.FC<{
  selected: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  unread?: number;
  onSettings?: () => void;
}> = ({ selected, onClick, icon, label, unread, onSettings }) => (
  <div
    className={`group w-full flex items-center justify-between px-2 py-1.5 mt-0.5 rounded-md text-sm transition-colors cursor-pointer ${
      selected ? "bg-dc-active text-white font-medium" : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
    } ${(unread ?? 0) > 0 && !selected ? "text-white font-semibold" : ""}`}
    onClick={onClick}
    role="button"
    tabIndex={0}
    onKeyDown={(e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onClick();
      }
    }}
  >
    <span className="flex items-center gap-2 truncate">
      {icon}
      <span className="truncate">{label}</span>
    </span>
    <span className="flex items-center gap-1 shrink-0">
      {onSettings && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onSettings();
          }}
          className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-dc-muted hover:text-white transition-opacity"
          title="グループ設定"
          aria-label="グループ設定"
        >
          <Settings className="w-3.5 h-3.5" />
        </button>
      )}
      <UnreadBadge count={unread} />
    </span>
  </div>
);

const IconButton: React.FC<{
  title: string;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}> = ({ title, onClick, danger, children }) => (
  <button
    onClick={onClick}
    title={title}
    aria-label={title}
    className={`p-1.5 rounded hover:bg-dc-hover transition-colors ${
      danger ? "text-dc-red" : "text-dc-muted hover:text-white"
    }`}
  >
    {children}
  </button>
);

const Avatar: React.FC<{
  id: string;
  name: string;
  color?: string | null;
  online?: boolean;
  size?: string;
  ringClass?: string;
}> = ({ id, name, color, online, size = "w-8 h-8 text-xs", ringClass = "border-dc-sidebar" }) => (
  <span className="relative shrink-0">
    <span
      className={`${size} rounded-full flex items-center justify-center font-bold text-white select-none`}
      style={{ backgroundColor: avatarColor(id, color) }}
    >
      {initial(name)}
    </span>
    {online !== undefined && (
      <span
        className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 ${ringClass} transition-colors ${
          online ? "bg-dc-green" : "bg-dc-muted"
        }`}
      />
    )}
  </span>
);

const DmCallButton: React.FC<{ inCall: boolean; disabled: boolean; onClick: () => void }> = ({
  inCall,
  disabled,
  onClick,
}) => (
  <button
    onClick={onClick}
    disabled={disabled && !inCall}
    title={inCall ? "通話を終了" : "1対1 音声通話を開始"}
    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors disabled:opacity-40 ${
      inCall ? "bg-dc-red text-white hover:bg-dc-red/90" : "bg-dc-green/20 hover:bg-dc-green text-dc-green hover:text-white"
    }`}
  >
    {inCall ? <PhoneOff className="w-3.5 h-3.5" /> : <Phone className="w-3.5 h-3.5" />}
    {inCall ? "通話終了" : "通話"}
  </button>
);

const DaySeparator: React.FC<{ label: string }> = ({ label }) => (
  <div className="flex items-center gap-3 my-4 select-none" role="separator">
    <div className="flex-1 h-px bg-white/10" />
    <span className="text-[11px] font-semibold text-dc-muted">{label}</span>
    <div className="flex-1 h-px bg-white/10" />
  </div>
);

const TypingDots: React.FC = () => (
  <span className="inline-flex items-end gap-0.5 h-3">
    {[0, 1, 2].map((i) => (
      <span
        key={i}
        className="w-1 h-1 rounded-full bg-dc-text animate-typing-dot"
        style={{ animationDelay: `${i * 0.15}s` }}
      />
    ))}
  </span>
);

const FeedSkeleton: React.FC = () => (
  <div className="space-y-5 pt-2" aria-busy="true">
    {[0, 1, 2, 3, 4].map((i) => (
      <div key={i} className="flex gap-3.5 px-2" style={{ opacity: 1 - i * 0.15 }}>
        <div className="w-10 h-10 rounded-full skeleton animate-shimmer shrink-0" />
        <div className="flex-1 space-y-2 pt-1">
          <div className="h-3 w-32 rounded skeleton animate-shimmer" />
          <div className="h-3 rounded skeleton animate-shimmer" style={{ width: `${60 + ((i * 17) % 35)}%` }} />
        </div>
      </div>
    ))}
  </div>
);
