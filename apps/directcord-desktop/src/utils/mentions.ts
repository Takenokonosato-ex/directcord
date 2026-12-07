/**
 * Mentions travel on the wire as `<@peer_id_hex>` / `<@everyone>` so they keep pointing at the
 * right person even if display names change or collide. The composer shows `@Name`.
 */

export const EVERYONE_ID = "everyone";
export const EVERYONE_LABEL = "everyone";
export const MENTION_TOKEN_RE = /<@([0-9a-f]{64}|everyone)>/g;

export interface MentionCandidate {
  id: string;
  name: string;
}

/** Display text for a mention target. */
export function mentionLabel(id: string, names: Record<string, string>): string {
  if (id === EVERYONE_ID) return EVERYONE_LABEL;
  return names[id] ?? id.slice(0, 8);
}

/** Replace wire tokens with readable `@Name` text (previews, copy, editing, notifications). */
export function decodeMentions(text: string, names: Record<string, string>): string {
  if (!text || !text.includes("<@")) return text;
  return text.replace(MENTION_TOKEN_RE, (_, id: string) => `@${mentionLabel(id, names)}`);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Turn `@Name` written in the composer into wire tokens. Longer names win so "@Taro Yamada"
 * is not captured as "@Taro". `@everyone` / `@全員` mention everybody.
 * Text inside inline/fenced code is left untouched.
 */
export function encodeMentions(text: string, candidates: MentionCandidate[]): string {
  if (!text.includes("@")) return text;
  const sorted = [...candidates]
    .filter((c) => c.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  const encodePlain = (chunk: string): string => {
    let out = chunk.replace(/(^|[^\w@<])@(everyone|全員)(?=$|[\s.,!?、。！？:;)」』\]])/g, "$1<@everyone>");
    for (const c of sorted) {
      const re = new RegExp(
        `(^|[^\\w@<])@${escapeRegExp(c.name)}(?=$|[\\s.,!?、。！？:;)」』\\]])`,
        "g"
      );
      out = out.replace(re, `$1<@${c.id}>`);
    }
    return out;
  };

  // Keep code spans/blocks literal.
  return text
    .split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    .map((part, i) => (i % 2 === 1 ? part : encodePlain(part)))
    .join("");
}

/** Whether a message mentions the given peer (directly or via @everyone). */
export function mentionsPeer(content: string, peerId: string): boolean {
  if (!content || !content.includes("<@")) return false;
  return content.includes(`<@${peerId}>`) || content.includes("<@everyone>");
}

/** The `@query` being typed right before the caret, if any. */
export function activeMentionQuery(
  text: string,
  caret: number
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^\s@<>`]{0,32})$/.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length - 1, query: m[2] };
}

/** Rank candidates for the autocomplete popup. */
export function filterCandidates(
  candidates: MentionCandidate[],
  query: string,
  limit = 8
): MentionCandidate[] {
  const q = query.toLowerCase();
  const scored = candidates
    .map((c) => {
      const name = c.name.toLowerCase();
      const score = !q ? 1 : name.startsWith(q) ? 0 : name.includes(q) ? 1 : -1;
      return { c, score };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => a.score - b.score || a.c.name.localeCompare(b.c.name));
  return scored.slice(0, limit).map((x) => x.c);
}
