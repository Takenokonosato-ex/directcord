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

export interface MessageDto {
  id: string;
  timestamp_ms: number;
  sender_id: string;
  sender_short: string;
  sender_name: string;
  scope: ScopeDto;
  content: string;
}

export interface WifiStatusDto {
  state: "connecting" | "hosting" | "joined" | "error";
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

export interface InitialStateDto {
  self_peer_id: string;
  self_short_id: string;
  display_name: string;
  listen_addr: string;
  wifi_status: WifiStatusDto;
  peers: PeerDto[];
  groups: GroupDto[];
  messages: MessageDto[];
  logs: LogEntryDto[];
}

export type AppEventDto =
  | { type: "wifi_status"; status: WifiStatusDto }
  | { type: "peer_connected"; peer: PeerDto }
  | { type: "peer_disconnected"; peer_id: string }
  | { type: "message"; message: MessageDto }
  | { type: "group_created"; group: GroupDto }
  | {
      type: "typing";
      peer_id: string;
      display_name: string;
      scope: ScopeDto;
      is_typing: boolean;
    }
  | { type: "log"; entry: LogEntryDto };

export type ActiveView =
  | { kind: "broadcast" }
  | { kind: "group"; group_id: string }
  | { kind: "direct"; peer_id: string };
