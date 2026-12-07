import React from "react";
import { invoke } from "@tauri-apps/api/core";

interface Props {
  text: string;
  /** Case-insensitive search term to highlight. */
  highlight?: string;
}

/**
 * Lightweight, safe Markdown renderer (no HTML injection): fenced code blocks, inline code,
 * bold (**text**), italic (*text*), strikethrough (~~text~~), "> " quotes and http(s) links.
 * Links open in the system browser via a validated Tauri command.
 */
export const MarkdownText = React.memo(function MarkdownText({ text, highlight }: Props) {
  if (!text) return null;

  const segments = text.split(/(```[\s\S]*?```)/g);

  return (
    <div className="whitespace-pre-wrap break-words leading-relaxed">
      {segments.map((seg, idx) => {
        if (seg.startsWith("```") && seg.endsWith("```") && seg.length >= 6) {
          const inner = seg.slice(3, -3).replace(/^[a-zA-Z0-9_+-]+\n/, "");
          return (
            <pre
              key={idx}
              className="my-1.5 p-2.5 rounded-md bg-[#1e1f22] border border-white/10 text-xs font-mono text-[#dbdee1] overflow-x-auto whitespace-pre"
            >
              <code>{inner}</code>
            </pre>
          );
        }
        return <React.Fragment key={idx}>{renderLines(seg, highlight)}</React.Fragment>;
      })}
    </div>
  );
});

function renderLines(input: string, highlight?: string): React.ReactNode[] {
  const lines = input.split("\n");
  return lines.map((line, idx) => {
    const isLast = idx === lines.length - 1;
    if (line.startsWith("> ")) {
      return (
        <div key={idx} className="pl-2.5 my-0.5 border-l-4 border-white/20 text-dc-text/90">
          {renderInline(line.slice(2), highlight)}
        </div>
      );
    }
    return (
      <React.Fragment key={idx}>
        {renderInline(line, highlight)}
        {!isLast && "\n"}
      </React.Fragment>
    );
  });
}

function openLink(e: React.MouseEvent, url: string) {
  e.preventDefault();
  invoke("open_external_url", { url }).catch(() => {});
}

function renderInline(input: string, highlight?: string): React.ReactNode[] {
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\s][^*]*\*|https?:\/\/[^\s<>"']+)/g;
  const parts = input.split(tokenRegex);

  return parts.map((part, idx) => {
    if (!part) return null;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 rounded bg-[#1e1f22] text-[#f2f3f5] font-mono text-[0.88em]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={idx} className="font-bold text-white">
          {withHighlight(part.slice(2, -2), highlight)}
        </strong>
      );
    }
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) {
      return (
        <s key={idx} className="opacity-70">
          {withHighlight(part.slice(2, -2), highlight)}
        </s>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return (
        <em key={idx} className="italic">
          {withHighlight(part.slice(1, -1), highlight)}
        </em>
      );
    }
    if (part.startsWith("http://") || part.startsWith("https://")) {
      return (
        <a
          key={idx}
          href={part}
          onClick={(e) => openLink(e, part)}
          title={`${part}\n（クリックでブラウザを開く）`}
          className="text-[#00a8fc] hover:underline cursor-pointer"
        >
          {part}
        </a>
      );
    }
    return <React.Fragment key={idx}>{withHighlight(part, highlight)}</React.Fragment>;
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function withHighlight(text: string, highlight?: string): React.ReactNode {
  const q = highlight?.trim();
  if (!q) return text;
  const re = new RegExp(`(${escapeRegExp(q)})`, "gi");
  const parts = text.split(re);
  if (parts.length === 1) return text;
  return parts.map((p, i) =>
    i % 2 === 1 ? (
      <mark key={i} className="bg-dc-yellow/40 text-white rounded px-0.5">
        {p}
      </mark>
    ) : (
      <React.Fragment key={i}>{p}</React.Fragment>
    )
  );
}
