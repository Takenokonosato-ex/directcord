import React from "react";

interface Props {
  text: string;
}

/**
 * Lightweight, safe Markdown renderer supporting fenced code blocks, inline code,
 * bold (**text**), italic (*text*), and http(s) links.
 */
export const MarkdownText: React.FC<Props> = ({ text }) => {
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
              className="my-1.5 p-2.5 rounded-md bg-[#1e1f22] border border-white/10 text-xs font-mono text-[#dbdee1] overflow-x-auto"
            >
              <code>{inner}</code>
            </pre>
          );
        }
        return <React.Fragment key={idx}>{renderInline(seg)}</React.Fragment>;
      })}
    </div>
  );
};

function renderInline(input: string): React.ReactNode[] {
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|https?:\/\/[^\s]+)/g;
  const parts = input.split(tokenRegex);

  return parts.map((part, idx) => {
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
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return (
        <em key={idx} className="italic">
          {part.slice(1, -1)}
        </em>
      );
    }
    if (part.startsWith("http://") || part.startsWith("https://")) {
      return (
        <a
          key={idx}
          href={part}
          target="_blank"
          rel="noreferrer"
          className="text-[#00a8fc] hover:underline"
        >
          {part}
        </a>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}
