import React, { useEffect, useMemo, useState } from "react";
import { Check, Crown, LogOut } from "lucide-react";
import { Modal } from "./Modal";
import type { GroupDto, PeerDto } from "../types";
import { avatarColor, initial } from "../utils/format";

interface Props {
  open: boolean;
  onClose: () => void;
  /** When set, the modal edits this group; otherwise it creates a new one. */
  group: GroupDto | null;
  peers: PeerDto[];
  selfPeerId: string;
  /** Names for members that are currently offline (from message history). */
  knownNames: Record<string, string>;
  onCreate: (name: string, members: string[]) => Promise<void>;
  onUpdate: (groupId: string, name: string, members: string[]) => Promise<void>;
  onLeave: (groupId: string) => Promise<void>;
}

export const GroupModal: React.FC<Props> = ({
  open,
  onClose,
  group,
  peers,
  selfPeerId,
  knownNames,
  onCreate,
  onUpdate,
  onLeave,
}) => {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);

  const isEdit = group !== null;
  const isCreator = !group || group.creator_id === selfPeerId;

  useEffect(() => {
    if (!open) return;
    setName(group?.name ?? "");
    setSelected(group ? group.members.filter((m) => m !== selfPeerId) : []);
    setConfirmLeave(false);
    setBusy(false);
  }, [open, group, selfPeerId]);

  // Online peers plus (in edit mode) offline existing members.
  const candidates = useMemo(() => {
    const map = new Map<string, { id: string; name: string; online: boolean }>();
    for (const p of peers) map.set(p.peer_id, { id: p.peer_id, name: p.display_name, online: true });
    if (group) {
      for (const m of group.members) {
        if (m !== selfPeerId && !map.has(m)) {
          map.set(m, { id: m, name: knownNames[m] ?? m.slice(0, 8), online: false });
        }
      }
    }
    return Array.from(map.values());
  }, [peers, group, selfPeerId, knownNames]);

  const toggle = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      if (group) {
        await onUpdate(group.id, trimmed, selected);
      } else {
        await onCreate(trimmed, selected.length > 0 ? selected : peers.map((p) => p.peer_id));
      }
      onClose();
    } catch {
      // The parent already surfaced the error as a toast; keep the dialog open.
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    if (!group) return;
    if (!confirmLeave) {
      setConfirmLeave(true);
      return;
    }
    setBusy(true);
    try {
      await onLeave(group.id);
      onClose();
    } catch {
      // surfaced by the parent
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? "グループ設定" : "グループチャットを作成"}
      description={
        isEdit
          ? isCreator
            ? "名前とメンバーを変更できます。外したメンバーには自動で通知されます。"
            : "グループの編集は作成者のみ可能です。"
          : "メンバーを選ばない場合は、接続中の全員が招待されます。"
      }
      footer={
        <>
          {isEdit && (
            <button
              onClick={leave}
              disabled={busy}
              className={`mr-auto inline-flex items-center gap-1.5 px-3 py-2 rounded-md text-sm font-medium transition-colors ${
                confirmLeave
                  ? "bg-dc-red text-white hover:bg-dc-red/90"
                  : "text-dc-red hover:bg-dc-red/10"
              }`}
            >
              <LogOut className="w-4 h-4" />
              {confirmLeave ? "本当に退出する" : "グループを退出"}
            </button>
          )}
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-md text-sm text-dc-muted hover:text-white hover:underline"
          >
            キャンセル
          </button>
          {isCreator && (
            <button
              onClick={submit}
              disabled={!name.trim() || busy}
              className="px-4 py-2 rounded-md text-sm font-medium bg-dc-blurple hover:bg-dc-blurpleHover disabled:opacity-40 text-white transition-colors"
            >
              {isEdit ? "保存" : "作成"}
            </button>
          )}
        </>
      }
    >
      <label className="block text-xs font-semibold uppercase text-dc-muted mb-1.5">
        グループ名
      </label>
      <input
        autoFocus
        value={name}
        disabled={!isCreator}
        maxLength={64}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
        }}
        placeholder="例: 開発チーム / ゲーム雑談"
        className="w-full px-3 py-2 rounded-md bg-dc-rail text-white text-sm outline-none focus:ring-2 focus:ring-dc-blurple mb-4 disabled:opacity-60 transition-shadow"
      />
      <label className="block text-xs font-semibold uppercase text-dc-muted mb-1.5">
        メンバー {isEdit && `(${selected.length + 1}人)`}
      </label>
      <div className="max-h-56 overflow-y-auto space-y-1">
        {isEdit && group && (
          <div className="flex items-center gap-2.5 px-2.5 py-1.5 rounded text-sm bg-dc-sidebar/60 text-dc-muted">
            <span
              className="w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold text-white"
              style={{ backgroundColor: avatarColor(selfPeerId) }}
            >
              {initial("自")}
            </span>
            <span className="flex-1">自分</span>
            {group.creator_id === selfPeerId && <Crown className="w-3.5 h-3.5 text-dc-yellow" />}
          </div>
        )}
        {candidates.length === 0 ? (
          <div className="text-xs text-dc-muted py-2">現在接続中の他PCはありません</div>
        ) : (
          candidates.map((c) => {
            const checked = selected.includes(c.id);
            return (
              <button
                key={c.id}
                disabled={!isCreator}
                onClick={() => toggle(c.id)}
                className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded text-sm transition-colors disabled:cursor-default ${
                  checked ? "bg-dc-blurple/25 text-white" : "bg-dc-sidebar text-dc-text hover:bg-dc-hover"
                }`}
              >
                <span
                  className="w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold text-white shrink-0"
                  style={{ backgroundColor: avatarColor(c.id) }}
                >
                  {initial(c.name)}
                </span>
                <span className="flex-1 text-left truncate">
                  {c.name}{" "}
                  <span className="text-xs text-dc-muted font-mono">#{c.id.slice(0, 8)}</span>
                  {!c.online && <span className="ml-1.5 text-[10px] text-dc-muted">オフライン</span>}
                </span>
                {group?.creator_id === c.id && <Crown className="w-3.5 h-3.5 text-dc-yellow" />}
                <span
                  className={`w-4 h-4 rounded border flex items-center justify-center transition-colors ${
                    checked ? "bg-dc-blurple border-dc-blurple" : "border-white/30"
                  }`}
                >
                  {checked && <Check className="w-3 h-3 text-white animate-pop" />}
                </span>
              </button>
            );
          })
        )}
      </div>
    </Modal>
  );
};
