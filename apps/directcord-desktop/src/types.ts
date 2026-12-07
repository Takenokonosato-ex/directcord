export interface PeerDto {
  peer_id: string;
  short_id: string;
  display_name: string;
  addr: string;
}

export interface GroupDto {
  id: string;
  name: string;
  creator_id: string;
  members: string[];
}

export type ScopeDto =
  | { kind: "broadcast" }
  | { kind: "group"; group_id: string }
  | { kind: "direct"; peer_id: string };

export interface AttachmentDto {
  file_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
}

export interface MessageDto {
  id: string;
  timestamp_ms: number;
  sender_id: string;
  sender_short: string;
  sender_name: string;
  scope: ScopeDto;
  content: string;
  reply_to?: string | null;
  attachment?: AttachmentDto | null;
  edited_at_ms?: number | null;
}

export interface WifiStatusDto {
  state: "connecting" | "hosting" | "joined" | "error" | "idle";
  ssid: string | null;
  detail: string;
}

export interface RoomDto {
  ssid: string;
  room_name: string;
  is_open: boolean;
}

export interface LogEntryDto {
  timestamp_ms: number;
  message: string;
}

/** message_id -> emoji -> peer_ids[] */
export type ReactionsMap = Record<string, Record<string, string[]>>;

export interface InitialStateDto {
  self_peer_id: string;
  self_short_id: string;
  display_name: string;
  listen_addr: string;
  wifi_status: WifiStatusDto;
  peers: PeerDto[];
  groups: GroupDto[];
  messages: MessageDto[];
  reactions: ReactionsMap;
  logs: LogEntryDto[];
}

export type AppEventDto =
  | { type: "wifi_status"; status: WifiStatusDto }
  | { type: "peer_connected"; peer: PeerDto }
  | { type: "peer_disconnected"; peer_id: string }
  | { type: "message"; message: MessageDto }
  | { type: "group_created"; group: GroupDto }
  | { type: "group_removed"; group_id: string }
  | {
      type: "message_edited";
      message_id: string;
      content: string;
      edited_at_ms: number;
    }
  | { type: "message_deleted"; message_id: string }
  | {
      type: "typing";
      peer_id: string;
      display_name: string;
      scope: ScopeDto;
      is_typing: boolean;
    }
  | {
      type: "reaction";
      peer_id: string;
      message_id: string;
      emoji: string;
      added: boolean;
    }
  | {
      type: "voice_state";
      peer_id: string;
      display_name: string;
      channel_id: string | null;
    }
  | {
      type: "voice_audio";
      peer_id: string;
      sample_rate: number;
      pcm_base64: string;
    }
  | { type: "log"; entry: LogEntryDto };

export type ActiveView =
  | { kind: "broadcast" }
  | { kind: "group"; group_id: string }
  | { kind: "direct"; peer_id: string };

export interface UserSettings {
  notificationSound: boolean;
  compactMode: boolean;
  fontSize: "sm" | "md" | "lg";
  customAvatarColor: string | null;
  micDeviceId: string;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  outputVolume: number; // 0..200 (%)
  reduceMotion: boolean;
  enterToSend: boolean;
  /** Windows toast notifications: every message, only mentions/DMs, or none. */
  notifyMode: "all" | "mentions" | "off";
  /** Closing the window keeps DirectCord running in the task tray. */
  closeToTray: boolean;
}

export const DEFAULT_SETTINGS: UserSettings = {
  notificationSound: true,
  compactMode: false,
  fontSize: "md",
  customAvatarColor: null,
  micDeviceId: "",
  echoCancellation: true,
  noiseSuppression: true,
  outputVolume: 100,
  reduceMotion: false,
  enterToSend: true,
  notifyMode: "mentions",
  closeToTray: true,
};

/** A file waiting in the composer (pasted, dropped or picked) until the message is sent. */
export interface PendingAttachment {
  key: string;
  name: string;
  size: number;
  mime: string;
  /** In-memory file (paste of image data, drag & drop, file picker). */
  file?: File;
  /** Path on disk (files copied in Explorer and pasted with Ctrl+V). */
  path?: string;
  /** Object/data URL for image previews. */
  previewUrl?: string;
}

export type ToastKind = "info" | "success" | "error";

export interface ToastItem {
  id: number;
  kind: ToastKind;
  text: string;
  action?: { label: string; onClick: () => void };
}
