import { getMessageText } from "../types.js";

const ROLE_LABELS: Record<string, string> = { user: "[USER]", assistant: "[ASSISTANT]" };

export function applyRecentMessageLimit(parts: string[], recentMessages = 0): string[] {
  if (Number.isFinite(recentMessages) && recentMessages > 0) {
    return parts.slice(-recentMessages);
  }
  return parts;
}

/**
 * Entries after both the latest compaction (already flushed and summarized)
 * and `reviewedThroughId` (already reviewed). An unknown cursor id is ignored.
 */
export function entriesSinceReview(entries: unknown[], reviewedThroughId?: string): unknown[] {
  let start = 0;
  entries.forEach((entry, index) => {
    const { type, id } = (entry ?? {}) as { type?: unknown; id?: unknown };
    if (type === "compaction") start = Math.max(start, index + 1);
    if (reviewedThroughId !== undefined && id === reviewedThroughId) start = Math.max(start, index + 1);
  });
  return entries.slice(start);
}

export function lastEntryId(entries: unknown[]): string | undefined {
  const id = (entries.at(-1) as { id?: unknown } | undefined)?.id;
  return typeof id === "string" ? id : undefined;
}

/** User and assistant text only; tool results, system notices, and custom roles are not conversation. */
export function collectMessageParts(entries: unknown[], recentMessages = 0): string[] {
  const parts: string[] = [];

  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    if ((entry as { type?: unknown }).type !== "message") continue;

    const msg = (entry as { message?: unknown }).message;
    const role = (msg as { role?: unknown } | null)?.role;
    const label = typeof role === "string" ? ROLE_LABELS[role] : undefined;
    if (!label) continue;
    const text = getMessageText(msg);
    if (!text) continue;
    parts.push(`${label}: ${text}`);
  }

  return applyRecentMessageLimit(parts, recentMessages);
}
