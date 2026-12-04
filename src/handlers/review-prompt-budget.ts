import type { ReviewPromptInput } from "./background-review.js";

export const ENTRY_JOIN = "\n§\n";
const PART_JOIN = "\n\n";
const SECTION_SLACK_BYTES = 512;
const CONVERSATION_SHARE = 0.5;

export interface ReviewStores {
  memory: string[];
  user: string[];
  project: string[] | null;
  failures?: string[];
}

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

function terms(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (const token of lower.match(/[a-z0-9_][a-z0-9_.\-/]{2,}/g) ?? []) {
    out.push(token);
    if (token.includes("/")) out.push(...token.split("/").filter((segment) => segment.length >= 3));
  }
  for (const run of lower.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

function bm25Index(docs: string[]) {
  const docTerms = docs.map((d) => {
    const tf = new Map<string, number>();
    const t = terms(d);
    for (const term of t) tf.set(term, (tf.get(term) ?? 0) + 1);
    return { tf, length: t.length };
  });
  const avgLength = docTerms.reduce((n, d) => n + d.length, 0) / Math.max(1, docTerms.length);
  const documentFrequency = new Map<string, number>();
  for (const d of docTerms) for (const term of d.tf.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  const k1 = 1.2;
  const b = 0.75;
  return (query: string): number[] => {
    const queryTerms = new Set(terms(query));
    return docTerms.map((d) => {
      let score = 0;
      for (const term of queryTerms) {
        const f = d.tf.get(term);
        if (!f) continue;
        const df = documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
        score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / Math.max(1, avgLength))));
      }
      return score;
    });
  };
}

/** Most recent parts that fit in `budgetBytes`, in original order. */
export function fitRecentParts(parts: string[], budgetBytes: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const cost = byteLength(parts[i]) + byteLength(PART_JOIN);
    if (used + cost > budgetBytes) break;
    kept.push(parts[i]);
    used += cost;
  }
  return kept.reverse();
}

/**
 * Memory entries retrieved per conversation part (BM25 over ASCII words and
 * CJK bigrams), taken round-robin by rank: user parts before assistant parts,
 * newest first, so each recent user statement gets its closest entries before
 * any part gets a second one. Fills `budgetBytes` across all stores; each
 * store keeps its original entry order.
 */
export function selectRelevantEntries(stores: ReviewStores, queryParts: string[], budgetBytes: number): ReviewStores {
  const pool: { store: keyof ReviewStores; index: number; text: string }[] = [];
  for (const store of ["memory", "user", "project", "failures"] as const) {
    (stores[store] ?? []).forEach((text, index) => pool.push({ store, index, text }));
  }
  const score = bm25Index(pool.map((p) => p.text));
  const ordered = [...queryParts].reverse().sort((a, b) => Number(!a.startsWith("[USER]")) - Number(!b.startsWith("[USER]")));
  const rankings = ordered.map((part) => {
    const scores = score(part);
    return scores.map((s, i) => [s, i] as const).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).map(([, i]) => i);
  });
  const chosen = new Set<number>();
  let used = 0;
  const take = (i: number) => {
    if (chosen.has(i)) return;
    const cost = byteLength(pool[i].text) + byteLength(ENTRY_JOIN);
    if (used + cost > budgetBytes) return;
    chosen.add(i);
    used += cost;
  };
  const deepest = Math.max(0, ...rankings.map((r) => r.length));
  for (let rank = 0; rank < deepest && used < budgetBytes; rank++) {
    for (const ranking of rankings) if (rank < ranking.length) take(ranking[rank]);
  }
  const pick = (store: keyof ReviewStores) => pool.filter((p, i) => p.store === store && chosen.has(i)).map((p) => p.text);
  return {
    memory: pick("memory"),
    user: pick("user"),
    project: stores.project === null ? null : pick("project"),
    ...(stores.failures !== undefined ? { failures: pick("failures") } : {}),
  };
}

function joinWithOmission(selected: string[], total: number): string {
  const omitted = total - selected.length;
  const body = selected.join(ENTRY_JOIN);
  if (omitted <= 0) return body;
  return `${body}${body ? "\n" : ""}(${omitted} less relevant entries omitted for size; they still exist and must not be re-added)`;
}

/**
 * Bounds a review/flush/correction prompt to `budgetBytes` including
 * `overheadBytes` of fixed instructions: recent conversation first (up to half
 * of the remainder), then the memory entries most relevant to it.
 */
export function fitReviewPromptInput(
  parts: string[],
  stores: ReviewStores,
  budgetBytes: number,
  overheadBytes: number,
): ReviewPromptInput {
  const hasFailures = (stores.failures?.length ?? 0) > 0;
  const sectionSlack = SECTION_SLACK_BYTES + (hasFailures ? 64 : 0);
  const available = Math.max(0, budgetBytes - overheadBytes - sectionSlack);
  const fittedParts = fitRecentParts(parts, Math.floor(available * CONVERSATION_SHARE));
  const conversationBytes = byteLength(fittedParts.join(PART_JOIN));
  const omissionNotes = (hasFailures ? 4 : 3) * 120;
  const selected = selectRelevantEntries(stores, fittedParts, Math.max(0, available - conversationBytes - omissionNotes));
  return {
    parts: fittedParts,
    currentMemory: joinWithOmission(selected.memory, stores.memory.length),
    currentUser: joinWithOmission(selected.user, stores.user.length),
    currentProject: stores.project === null ? null : joinWithOmission(selected.project ?? [], stores.project.length),
    ...(hasFailures
      ? { currentFailures: joinWithOmission(selected.failures ?? [], stores.failures?.length ?? 0) }
      : {}),
  };
}

export function promptBytes(...texts: string[]): number {
  return texts.reduce((n, t) => n + byteLength(t), 0);
}
