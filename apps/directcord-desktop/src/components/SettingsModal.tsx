import React, { useEffect, useRef, useState } from "react";
import {
  Bell,
  Copy,
  LogOut,
  Mic,
  Palette,
  RefreshCw,
  Trash2,
  User,
  Volume2,
  Wifi,
  X,
  Check,
} from "lucide-react";
import type { UserSettings, WifiStatusDto } from "../types";
import { playNotificationChime, VoiceEngine } from "../utils/audio";

interface Props {
  open: boolean;
  onClose: () => void;
  displayName: string;
  selfPeerId: string;
  selfShortId: string;
  listenAddr: string;
  wifiStatus: WifiStatusDto;
  settings: UserSettings;
  onUpdateSettings: (next: UserSettings) => void;
  onSaveDisplayName: (name: string) => Promise<void>;
  onReconnectWifi: () => Promise<void>;
  onClearHistory: () => Promise<void>;
  onQuitApp: () => void;
}

const COLOR_SWATCHES = [
  "#5865f2",
  "#23a55a",
  "#f0b232",
  "#eb459e",
  "#00a8fc",
  "#f23f43",
  "#9b59b6",
  "#1abc9c",
];

type Tab = "profile" | "voice" | "appearance" | "network";

export const SettingsModal: React.FC<Props> = ({
  open,
  onClose,
  displayName,
  selfPeerId,
  selfShortId,
  listenAddr,
  wifiStatus,
  settings,
  onUpdateSettings,
  onSaveDisplayName,
  onReconnectWifi,
  onClearHistory,
  onQuitApp,
}) => {
  const [tab, setTab] = useState<Tab>("profile");
  const [nameInput, setNameInput] = useState(displayName);
  const [copied, setCopied] = useState(false);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [testingMic, setTestingMic] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [confirmClear, setConfirmClear] = useState(false);
  const testEngineRef = useRef<VoiceEngine | null>(null);

  useEffect(() => {
    setNameInput(displayName);
  }, [displayName, open]);

  useEffect(() => {
    if (!open) {
      testEngineRef.current?.stop();
      testEngineRef.current = null;
      setTestingMic(false);
      setMicLevel(0);
      return;
    }
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((devices) => {
        setMics(devices.filter((d) => d.kind === "audioinput"));
      })
      .catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const toggleMicTest = async () => {
    if (testingMic) {
      testEngineRef.current?.stop();
      testEngineRef.current = null;
      setTestingMic(false);
      setMicLevel(0);
      return;
    }
    try {
      const engine = new VoiceEngine();
      await engine.start(
        settings,
        () => {},
        (level) => setMicLevel(level)
      );
      testEngineRef.current = engine;
      setTestingMic(true);
    } catch {
      setTestingMic(false);
    }
  };

  const copyPeerId = () => {
    navigator.clipboard?.writeText(selfPeerId).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="fixed inset-0 z-50 bg-dc-bg flex animate-settings-in">
      {/* Left Navigation Sidebar */}
      <div className="w-60 bg-dc-sidebar flex flex-col py-8 px-4 border-r border-black/25">
        <div className="text-[11px] font-bold uppercase tracking-wider text-dc-muted px-2.5 mb-2">
          ユーザー設定
        </div>
        <button
          onClick={() => setTab("profile")}
          className={`flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm mb-1 ${
            tab === "profile"
              ? "bg-dc-active text-white font-medium"
              : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
          }`}
        >
          <User className="w-4 h-4" /> プロフィール
        </button>
        <button
          onClick={() => setTab("voice")}
          className={`flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm mb-1 ${
            tab === "voice"
              ? "bg-dc-active text-white font-medium"
              : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
          }`}
        >
          <Mic className="w-4 h-4" /> 音声・通話
        </button>
        <button
          onClick={() => setTab("appearance")}
          className={`flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm mb-1 ${
            tab === "appearance"
              ? "bg-dc-active text-white font-medium"
              : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
          }`}
        >
          <Palette className="w-4 h-4" /> 通知・表示
        </button>
        <button
          onClick={() => setTab("network")}
          className={`flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm mb-1 ${
            tab === "network"
              ? "bg-dc-active text-white font-medium"
              : "text-dc-muted hover:bg-dc-hover hover:text-dc-text"
          }`}
        >
          <Wifi className="w-4 h-4" /> ネットワーク・データ
        </button>

        <div className="mt-auto text-[11px] text-dc-muted px-2.5">
          DirectCord v0.3.0
          <br />
          Wi-Fi Direct + QUIC P2P
        </div>
      </div>

      {/* Right Content Area */}
      <div className="flex-1 overflow-y-auto p-10 max-w-2xl">
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-xl font-bold text-white">
            {tab === "profile" && "プロフィール"}
            {tab === "voice" && "音声・通話設定"}
            {tab === "appearance" && "通知・表示設定"}
            {tab === "network" && "ネットワーク・ストレージ"}
          </h2>
          <button
            onClick={onClose}
            className="w-9 h-9 rounded-full border border-dc-muted/40 flex items-center justify-center text-dc-muted hover:text-white hover:border-white transition-colors"
            title="設定を閉じる"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab 1: Profile */}
        {tab === "profile" && (
          <div className="space-y-6">
            <div className="p-4 rounded-xl bg-dc-sidebar border border-white/10 space-y-4">
              <div>
                <label className="block text-xs font-semibold uppercase text-dc-muted mb-1.5">
                  表示名
                </label>
                <div className="flex gap-2">
                  <input
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    className="flex-1 px-3 py-2 rounded-md bg-dc-rail text-white text-sm outline-none focus:ring-2 focus:ring-dc-blurple"
                  />
                  <button
                    onClick={() => onSaveDisplayName(nameInput.trim() || displayName)}
                    className="px-4 py-2 rounded-md bg-dc-blurple hover:bg-dc-blurpleHover text-white text-sm font-medium"
                  >
                    保存
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase text-dc-muted mb-2">
                  アバターカラー
                </label>
                <div className="flex items-center gap-2.5 flex-wrap">
                  {COLOR_SWATCHES.map((c) => (
                    <button
                      key={c}
                      onClick={() => onUpdateSettings({ ...settings, customAvatarColor: c })}
                      className={`w-8 h-8 rounded-full flex items-center justify-center transition-transform ${
                        settings.customAvatarColor === c
                          ? "ring-2 ring-white scale-110"
                          : "hover:scale-105"
                      }`}
                      style={{ backgroundColor: c }}
                    >
                      {settings.customAvatarColor === c && (
                        <Check className="w-4 h-4 text-white" />
                      )}
                    </button>
                  ))}
                  <button
                    onClick={() => onUpdateSettings({ ...settings, customAvatarColor: null })}
                    className="text-xs text-dc-muted hover:text-white ml-2"
                  >
                    自動に戻す
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase text-dc-muted mb-1.5">
                  あなたの Peer ID（Ed25519 公開鍵）
                </label>
                <div className="flex items-center gap-2 bg-dc-rail px-3 py-2 rounded-md">
                  <code className="text-xs font-mono text-dc-text truncate flex-1">
                    #{selfShortId} ({selfPeerId})
                  </code>
                  <button
                    onClick={copyPeerId}
                    className="text-xs text-dc-muted hover:text-white inline-flex items-center gap-1 shrink-0"
                  >
                    {copied ? <Check className="w-3.5 h-3.5 text-dc-green" /> : <Copy className="w-3.5 h-3.5" />}
                    {copied ? "コピー済" : "コピー"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Tab 2: Voice */}
        {tab === "voice" && (
          <div className="space-y-5">
            <div className="p-4 rounded-xl bg-dc-sidebar border border-white/10 space-y-4">
              <div>
                <label className="block text-xs font-semibold uppercase text-dc-muted mb-1.5">
                  入力デバイス（マイク）
                </label>
                <select
                  value={settings.micDeviceId}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, micDeviceId: e.target.value })
                  }
                  className="w-full px-3 py-2 rounded-md bg-dc-rail text-white text-sm outline-none"
                >
                  <option value="">既定のマイク（Windows標準）</option>
                  {mics.map((m) => (
                    <option key={m.deviceId} value={m.deviceId}>
                      {m.label || `マイク (${m.deviceId.slice(0, 8)})`}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-semibold uppercase text-dc-muted flex items-center gap-1.5">
                    <Volume2 className="w-3.5 h-3.5" /> スピーカー出力音量
                  </label>
                  <span className="text-xs font-mono text-white">{settings.outputVolume}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={200}
                  value={settings.outputVolume}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, outputVolume: Number(e.target.value) })
                  }
                  className="w-full accent-dc-blurple"
                />
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-white/10">
                <div>
                  <div className="text-sm font-medium text-white">エコーキャンセル</div>
                  <div className="text-xs text-dc-muted">スピーカー音の回り込みを低減します</div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.echoCancellation}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, echoCancellation: e.target.checked })
                  }
                  className="w-4 h-4 accent-dc-blurple"
                />
              </div>

              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-white">ノイズ抑制</div>
                  <div className="text-xs text-dc-muted">環境音・ファンノイズを軽減します</div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.noiseSuppression}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, noiseSuppression: e.target.checked })
                  }
                  className="w-4 h-4 accent-dc-blurple"
                />
              </div>

              <div className="pt-3 border-t border-white/10">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-sm font-medium text-white">マイク入力テスト</span>
                  <button
                    onClick={toggleMicTest}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium text-white ${
                      testingMic ? "bg-dc-red" : "bg-dc-blurple hover:bg-dc-blurpleHover"
                    }`}
                  >
                    {testingMic ? "テスト停止" : "テスト開始"}
                  </button>
                </div>
                <div className="h-2.5 w-full rounded-full bg-dc-rail overflow-hidden">
                  <div
                    className="h-full bg-dc-green transition-all duration-75"
                    style={{ width: `${micLevel}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Tab 3: Appearance & Notifications */}
        {tab === "appearance" && (
          <div className="space-y-5">
            <div className="p-4 rounded-xl bg-dc-sidebar border border-white/10 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-white flex items-center gap-1.5">
                    <Bell className="w-4 h-4 text-dc-blurple" /> メッセージ受信通知音
                  </div>
                  <div className="text-xs text-dc-muted">
                    別チャンネルやバックグラウンドでの受信時にチャイムを鳴らします
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    onClick={playNotificationChime}
                    className="px-2.5 py-1 rounded bg-dc-rail text-xs text-dc-text hover:text-white"
                  >
                    試聴
                  </button>
                  <input
                    type="checkbox"
                    checked={settings.notificationSound}
                    onChange={(e) =>
                      onUpdateSettings({ ...settings, notificationSound: e.target.checked })
                    }
                    className="w-4 h-4 accent-dc-blurple"
                  />
                </div>
              </div>

              <div className="pt-3 border-t border-white/10">
                <div className="text-sm font-medium text-white">Windows 通知</div>
                <div className="text-xs text-dc-muted mb-2">
                  ウィンドウが裏にある・トレイに格納中・別チャンネルを表示中のときにデスクトップ通知を出します
                </div>
                <div className="flex gap-2">
                  {(
                    [
                      ["all", "すべてのメッセージ"],
                      ["mentions", "@メンションとDMのみ"],
                      ["off", "オフ"],
                    ] as const
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      onClick={() => onUpdateSettings({ ...settings, notifyMode: mode })}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                        settings.notifyMode === mode
                          ? "bg-dc-blurple text-white"
                          : "bg-dc-rail text-dc-muted hover:text-white"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-white/10">
                <div>
                  <div className="text-sm font-medium text-white">× で閉じてもタスクトレイに常駐</div>
                  <div className="text-xs text-dc-muted">
                    閉じてもバックグラウンドで受信・通知を続けます。完全に終了するにはトレイアイコンの右クリック →「終了」
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.closeToTray}
                  onChange={(e) => onUpdateSettings({ ...settings, closeToTray: e.target.checked })}
                  className="w-4 h-4 accent-dc-blurple"
                />
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-white/10">
                <div>
                  <div className="text-sm font-medium text-white">コンパクト表示</div>
                  <div className="text-xs text-dc-muted">
                    メッセージ間隔を詰めてより多くの履歴を表示します
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.compactMode}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, compactMode: e.target.checked })
                  }
                  className="w-4 h-4 accent-dc-blurple"
                />
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-white/10">
                <div>
                  <div className="text-sm font-medium text-white">アニメーションを減らす</div>
                  <div className="text-xs text-dc-muted">
                    メッセージ表示・モーダル・トーストの動きを最小限にします
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.reduceMotion}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, reduceMotion: e.target.checked })
                  }
                  className="w-4 h-4 accent-dc-blurple"
                />
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-white/10">
                <div>
                  <div className="text-sm font-medium text-white">Enter で送信</div>
                  <div className="text-xs text-dc-muted">
                    オフにすると Ctrl+Enter で送信、Enter で改行します
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.enterToSend}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, enterToSend: e.target.checked })
                  }
                  className="w-4 h-4 accent-dc-blurple"
                />
              </div>

              <div className="pt-3 border-t border-white/10">
                <label className="block text-xs font-semibold uppercase text-dc-muted mb-2">
                  チャット文字サイズ
                </label>
                <div className="flex gap-2">
                  {(["sm", "md", "lg"] as const).map((sz) => (
                    <button
                      key={sz}
                      onClick={() => onUpdateSettings({ ...settings, fontSize: sz })}
                      className={`px-4 py-1.5 rounded-md text-xs font-medium ${
                        settings.fontSize === sz
                          ? "bg-dc-blurple text-white"
                          : "bg-dc-rail text-dc-muted hover:text-white"
                      }`}
                    >
                      {sz === "sm" ? "小" : sz === "md" ? "標準" : "大"}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Tab 4: Network & Data */}
        {tab === "network" && (
          <div className="space-y-5">
            <div className="p-4 rounded-xl bg-dc-sidebar border border-white/10 space-y-3">
              <div className="text-sm font-semibold text-white">Wi-Fi Direct ステータス</div>
              <div className="text-xs text-dc-muted space-y-1 font-mono bg-dc-rail p-3 rounded-md">
                <div>状態: {wifiStatus.state}</div>
                <div>SSID: {wifiStatus.ssid ?? "-"}</div>
                <div>詳細: {wifiStatus.detail}</div>
                <div>QUIC Listen: {listenAddr}</div>
              </div>
              <button
                onClick={onReconnectWifi}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-dc-blurple hover:bg-dc-blurpleHover text-white text-xs font-medium"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Wi-Fi Direct を再スキャン＆再接続
              </button>
              <p className="text-[11px] text-dc-muted leading-relaxed">
                近くのホストへは Wi-Fi Direct (P2P) で接続するため、通常のWi-Fiは切れません。
                P2Pに対応しない環境では互換モードで接続し、切断・アプリ終了時（次回起動時も）元のWi-Fiへ自動で戻します。
              </p>
            </div>

            <div className="p-4 rounded-xl bg-dc-sidebar border border-white/10 flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-semibold text-white">DirectCord を終了</div>
                <p className="text-xs text-dc-muted">接続を閉じ、Wi-Fiを元に戻してアプリを完全に終了します。</p>
              </div>
              <button
                onClick={onQuitApp}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-dc-rail hover:bg-dc-red text-dc-text hover:text-white text-xs font-medium transition-colors shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" /> 終了
              </button>
            </div>

            <div className="p-4 rounded-xl bg-dc-sidebar border border-dc-red/30 space-y-3">
              <div className="text-sm font-semibold text-white">ローカルチャット履歴の削除</div>
              <p className="text-xs text-dc-muted">
                このPCに保存されたSQLiteのメッセージ・リアクション履歴をすべて消去します（自分のPeerIDと設定は保持されます）。
              </p>
              {!confirmClear ? (
                <button
                  onClick={() => setConfirmClear(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-dc-red/20 hover:bg-dc-red text-dc-red hover:text-white text-xs font-medium transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" /> チャット履歴をクリア
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    onClick={async () => {
                      await onClearHistory();
                      setConfirmClear(false);
                    }}
                    className="px-3.5 py-2 rounded-md bg-dc-red text-white text-xs font-medium"
                  >
                    本当に削除する
                  </button>
                  <button
                    onClick={() => setConfirmClear(false)}
                    className="px-3 py-2 rounded-md text-xs text-dc-muted hover:text-white"
                  >
                    キャンセル
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
