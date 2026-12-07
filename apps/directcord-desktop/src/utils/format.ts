import { decodeMentions } from "./mentions";
import type { ActiveView, MessageDto, ScopeDto } from "../types";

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

export function avatarColor(id: string, custom?: string | null): string {
  if (custom) return custom;
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

/** First grapheme of a name, safe for emoji / surrogate pairs. */
export function initial(name: string): string {
  const first = Array.from(name.trim())[0];
  return (first ?? "?").toUpperCase();
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
}

export function formatFullTime(ts: number): string {
  return new Date(ts).toLocaleString("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatLogTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** "今日" / "昨日" / "2026年12月5日(土)" */
export function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (dayKey(ts) === dayKey(today.getTime())) return "今日";
  if (dayKey(ts) === dayKey(yesterday.getTime())) return "昨日";
  return d.toLocaleDateString("ja-JP", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function viewKey(view: ActiveView): string {
  if (view.kind === "broadcast") return "broadcast";
  if (view.kind === "group") return `group:${view.group_id}`;
  return `direct:${view.peer_id}`;
}

export function viewToScope(view: ActiveView): ScopeDto {
  if (view.kind === "broadcast") return { kind: "broadcast" };
  if (view.kind === "group") return { kind: "group", group_id: view.group_id };
  return { kind: "direct", peer_id: view.peer_id };
}

/** View a scope belongs to, from the local user's point of view. */
export function scopeViewKey(scope: ScopeDto, senderId: string, selfPeerId: string): string {
  if (scope.kind === "broadcast") return "broadcast";
  if (scope.kind === "group") return `group:${scope.group_id}`;
  const other = senderId === selfPeerId ? scope.peer_id : senderId;
  return `direct:${other}`;
}

export function messageViewKey(msg: MessageDto, selfPeerId: string): string {
  return scopeViewKey(msg.scope, msg.sender_id, selfPeerId);
}

export function dmVoiceChannelId(a: string, b: string): string {
  const sorted = [a, b].sort();
  return `dm-call:${sorted[0].slice(0, 8)}-${sorted[1].slice(0, 8)}`;
}

export async function fileToBase64(file: File): Promise<string> {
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

export function messagePreview(msg: MessageDto, names?: Record<string, string>): string {
  if (msg.content) return names ? decodeMentions(msg.content, names) : msg.content;
  return msg.attachment?.file_name || "添付ファイル";
}
