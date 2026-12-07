import React, { useEffect, useRef, useState } from "react";
import { Copy, Pencil, Reply, SmilePlus, Trash2 } from "lucide-react";
import type { MessageDto } from "../types";
import { MarkdownText } from "./MarkdownText";
import { AttachmentView } from "./AttachmentView";
import { avatarColor, formatFullTime, formatTime, initial, messagePreview } from "../utils/format";
import { decodeMentions, mentionsPeer } from "../utils/mentions";

export const QUICK_EMOJIS = ["👍", "❤️", "😂", "🔥", "👀", "🎉", "😮", "🙏"];

interface Props {
  msg: MessageDto;
  compact: boolean;
  selfPeerId: string;
  selfAvatarColor: string | null;
  repliedMsg: MessageDto | null | undefined;
  reactions: Record<string, string[]> | undefined;
  peerNames: Record<string, string>;
  textSizeClass: string;
  highlight: string;
  isNew: boolean;
  isFlashing: boolean;
  isEditing: boolean;
  onReact: (msg: MessageDto, emoji: string) => void;
  onReply: (msg: MessageDto) => void;
  onStartEdit: (msg: MessageDto) => void;
  onCancelEdit: () => void;
  onSaveEdit: (msg: MessageDto, content: string) => void;
  onDelete: (msg: MessageDto) => void;
  onJumpTo: (messageId: string) => void;
  onImageClick: (url: string, name: string) => void;
  onSaved: (path: string) => void;
  onError: (message: string) => void;
  onCopy: (text: string) => void;
}

export const MessageItem = React.memo(function MessageItem(props: Props) {
  const {
    msg,
    compact,
    selfPeerId,
    selfAvatarColor,
    repliedMsg,
    reactions,
    peerNames,
    textSizeClass,
    highlight,
    isNew,
    isFlashing,
    isEditing,
  } = props;
  const isSelf = msg.sender_id === selfPeerId;
  const mentionsMe = !isSelf && mentionsPeer(msg.content, selfPeerId);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAllEmojis, setShowAllEmojis] = useState(false);
  const reactionEntries = Object.entries(reactions || {});

  useEffect(() => {
    if (!confirmDelete) return;
    const t = window.setTimeout(() => setConfirmDelete(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmDelete]);

  const toolbarEmojis = showAllEmojis ? QUICK_EMOJIS : QUICK_EMOJIS.slice(0, 4);

  return (
    <div
      id={`msg-${msg.id}`}
      className={`group relative flex gap-3.5 px-2 py-0.5 rounded transition-colors duration-150 ${
        isEditing
          ? "bg-dc-blurple/10"
          : mentionsMe
          ? "bg-dc-yellow/[0.08] hover:bg-dc-yellow/[0.12] shadow-[inset_2px_0_0_#f0b232]"
          : "hover:bg-black/10"
      } ${compact ? "" : "mt-3 pt-1"} ${isNew ? "animate-msg-in" : ""} ${
        isFlashing ? "animate-highlight" : ""
      }`}
      onMouseLeave={() => {
        setShowAllEmojis(false);
      }}
    >
      {/* Hover action bar */}
      {!isEditing && (
        <div className="flex opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto translate-y-1 group-hover:translate-y-0 transition-all duration-150 items-center gap-0.5 absolute -top-3.5 right-3 bg-dc-sidebar border border-white/10 rounded-md shadow-lg px-1 py-0.5 z-10">
          {toolbarEmojis.map((em) => (
            <button
              key={em}
              onClick={() => props.onReact(msg, em)}
              className="w-7 h-7 rounded hover:bg-dc-hover flex items-center justify-center text-sm hover:scale-125 transition-transform"
              title={`${em} でリアクション`}
            >
              {em}
            </button>
          ))}
          {!showAllEmojis && (
            <button
              onClick={() => setShowAllEmojis(true)}
              className="w-7 h-7 rounded hover:bg-dc-hover text-dc-muted hover:text-white flex items-center justify-center"
              title="その他のリアクション"
            >
              <SmilePlus className="w-4 h-4" />
            </button>
          )}
          <div className="w-[1px] h-4 bg-white/10 mx-0.5" />
          <ToolbarButton title="返信" onClick={() => props.onReply(msg)}>
            <Reply className="w-4 h-4" />
          </ToolbarButton>
          {msg.content && (
            <ToolbarButton title="テキストをコピー" onClick={() => props.onCopy(decodeMentions(msg.content, peerNames))}>
              <Copy className="w-4 h-4" />
            </ToolbarButton>
          )}
          {isSelf && (
            <ToolbarButton title="編集" onClick={() => props.onStartEdit(msg)}>
              <Pencil className="w-4 h-4" />
            </ToolbarButton>
          )}
          {isSelf && (
            <ToolbarButton
              title={confirmDelete ? "もう一度クリックで削除" : "削除（Shift+クリックで即削除）"}
              danger
              active={confirmDelete}
              onClick={(e) => {
                if (confirmDelete || e.shiftKey) {
                  setConfirmDelete(false);
                  props.onDelete(msg);
                } else {
                  setConfirmDelete(true);
                }
              }}
            >
              <Trash2 className="w-4 h-4" />
            </ToolbarButton>
          )}
        </div>
      )}

      {compact ? (
        <div
          className="w-10 shrink-0 text-[10px] text-transparent group-hover:text-dc-muted text-right pt-1 font-mono transition-colors"
          title={formatFullTime(msg.timestamp_ms)}
        >
          {formatTime(msg.timestamp_ms)}
        </div>
      ) : (
        <div
          className="w-10 h-10 rounded-full shrink-0 flex items-center justify-center text-sm font-bold text-white mt-0.5 select-none"
          style={{ backgroundColor: avatarColor(msg.sender_id, isSelf ? selfAvatarColor : null) }}
        >
          {initial(msg.sender_name)}
        </div>
      )}

      <div className="min-w-0 flex-1">
        {msg.reply_to && (
          <button
            onClick={() => repliedMsg && props.onJumpTo(repliedMsg.id)}
            disabled={!repliedMsg}
            className="flex items-center gap-1.5 text-xs text-dc-muted mb-0.5 pl-2 border-l-2 border-dc-blurple/70 truncate max-w-full hover:text-dc-text transition-colors disabled:cursor-default"
          >
            <Reply className="w-3 h-3 shrink-0" />
            {repliedMsg ? (
              <>
                <span className="font-medium text-dc-text">{repliedMsg.sender_name}:</span>
                <span className="truncate">{messagePreview(repliedMsg, peerNames)}</span>
              </>
            ) : (
              <span className="italic">元のメッセージは削除されたか、読み込まれていません</span>
            )}
          </button>
        )}

        {!compact && (
          <div className="flex items-baseline gap-2">
            <span className="font-semibold text-[15px] text-white">{msg.sender_name}</span>
            {isSelf && (
              <span className="text-[10px] px-1.5 rounded bg-dc-blurple/30 text-indigo-300 font-medium">
                あなた
              </span>
            )}
            <span className="text-[11px] text-dc-muted" title={formatFullTime(msg.timestamp_ms)}>
              {formatTime(msg.timestamp_ms)}
            </span>
          </div>
        )}

        {isEditing ? (
          <EditBox
            initial={decodeMentions(msg.content, peerNames)}
            onCancel={props.onCancelEdit}
            onSave={(content) => props.onSaveEdit(msg, content)}
          />
        ) : (
          msg.content && (
            <div className={`${textSizeClass} text-dc-text`}>
              <MarkdownText text={msg.content} highlight={highlight} />
              {msg.edited_at_ms ? (
                <span
                  className="text-[10px] text-dc-muted ml-1 select-none"
                  title={`編集: ${formatFullTime(msg.edited_at_ms)}`}
                >
                  (編集済み)
                </span>
              ) : null}
            </div>
          )
        )}

        {msg.attachment && (
          <AttachmentView
            attachment={msg.attachment}
            onImageClick={props.onImageClick}
            onSaved={props.onSaved}
            onError={props.onError}
          />
        )}

        {reactionEntries.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-1.5">
            {reactionEntries.map(([emoji, peerList]) => {
              const mine = peerList.includes(selfPeerId);
              const who = peerList
                .map((p) => (p === selfPeerId ? "あなた" : peerNames[p] ?? p.slice(0, 8)))
                .join(", ");
              return (
                <button
                  key={`${emoji}-${peerList.length}`}
                  onClick={() => props.onReact(msg, emoji)}
                  title={who}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border transition-colors animate-pop ${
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
});

const ToolbarButton: React.FC<{
  title: string;
  onClick: (e: React.MouseEvent) => void;
  danger?: boolean;
  active?: boolean;
  children: React.ReactNode;
}> = ({ title, onClick, danger, active, children }) => (
  <button
    onClick={onClick}
    title={title}
    aria-label={title}
    className={`p-1.5 rounded transition-colors ${
      active
        ? "bg-dc-red text-white"
        : danger
        ? "text-dc-muted hover:bg-dc-red/20 hover:text-dc-red"
        : "text-dc-muted hover:bg-dc-hover hover:text-white"
    }`}
  >
    {children}
  </button>
);

const EditBox: React.FC<{
  initial: string;
  onCancel: () => void;
  onSave: (content: string) => void;
}> = ({ initial: initialText, onCancel, onSave }) => {
  const [value, setValue] = useState(initialText);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [value]);

  return (
    <div className="mt-1">
      <textarea
        ref={ref}
        value={value}
        rows={1}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (value.trim()) onSave(value);
          }
        }}
        className="w-full bg-dc-input text-dc-text text-[15px] rounded-md px-3 py-2 outline-none resize-none focus:ring-2 focus:ring-dc-blurple/60"
      />
      <div className="text-[11px] text-dc-muted mt-1">
        Esc で
        <button onClick={onCancel} className="text-[#00a8fc] hover:underline mx-1">
          キャンセル
        </button>
        ・ Enter で
        <button
          onClick={() => value.trim() && onSave(value)}
          className="text-[#00a8fc] hover:underline mx-1"
        >
          保存
        </button>
      </div>
    </div>
  );
};
