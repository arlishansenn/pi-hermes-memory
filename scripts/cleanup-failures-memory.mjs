#!/usr/bin/env node
/**
 * Safe backup + deduplication + sidecar pruning utility for pi-hermes-memory.
 *
 * Defaults to read-only --dry-run mode. Pass --apply to write a full timestamped
 * backup of failures.md + manifest.json before atomically deduplicating failures.md
 * and pruning excess .recovery-* / .retired-* snapshot sidecars.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const ENTRY_DELIMITER = "\n§\n";

const METADATA_RE = /^(.*?)\s*<!--\s*created=([^,]+),\s*last=([^,>]+)(?:,\s*project64=([A-Za-z0-9_-]+))?\s*-->\s*$/s;
const CATEGORY_RE = /^\[([a-z0-9_-]+)\]\s*/i;
const SIDECAR_RE = /^\.(MEMORY\.md|USER\.md|failures\.md)\.(recovery|retired)-\d+-[0-9a-f-]+$/i;

const STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "not", "are", "was", "were",
  "have", "has", "had", "but", "when", "into", "only", "also", "use", "used", "using",
  "failed", "failure", "instead", "must", "should", "after", "before", "still", "because",
]);

export function decodeFailureEntry(raw) {
  const trimmed = String(raw ?? "").trim();
  const match = trimmed.match(METADATA_RE);
  const text = match ? match[1].trim() : trimmed;
  const catMatch = text.match(CATEGORY_RE);
  if (match) {
    return {
      raw: trimmed,
      text,
      category: catMatch ? catMatch[1].toLowerCase() : null,
      created: match[2].trim(),
      last: match[3].trim(),
      project64: match[4]?.trim() || null,
      hasMetadata: true,
    };
  }
  return {
    raw: trimmed,
    text,
    category: catMatch ? catMatch[1].toLowerCase() : null,
    created: null,
    last: null,
    project64: null,
    hasMetadata: false,
  };
}

export function encodeFailureEntry(entry) {
  if (!entry.created && !entry.last && !entry.project64) return entry.text;
  const today = new Date().toISOString().slice(0, 10);
  const created = entry.created || entry.last || today;
  const last = entry.last || created;
  const projectSuffix = entry.project64 ? `, project64=${entry.project64}` : "";
  return `${entry.text} <!-- created=${created}, last=${last}${projectSuffix} -->`;
}

export function normalizeFailureKey(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[`"'“”‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function featureTokens(text) {
  const body = String(text ?? "")
    .replace(CATEGORY_RE, "")
    .normalize("NFKC")
    .toLowerCase();
  const features = new Set();
  for (const token of body.match(/(?:#\d+|[a-z0-9_][a-z0-9_.\-/]{2,})/g) ?? []) {
    if (!STOPWORDS.has(token)) features.add(token);
    if (token.includes("/")) {
      for (const seg of token.split("/")) {
        if (seg.length >= 3 && !STOPWORDS.has(seg)) features.add(seg);
      }
    }
  }
  for (const run of body.match(/[\u3400-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) features.add(run.slice(i, i + 2));
  }
  return features;
}

function similarityScore(setA, setB) {
  const minSize = Math.min(setA.size, setB.size);
  if (minSize < 5) return { jaccard: 0, containment: 0 };
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let intersection = 0;
  for (const item of smaller) {
    if (larger.has(item)) intersection++;
  }
  if (intersection === 0) return { jaccard: 0, containment: 0 };
  const union = setA.size + setB.size - intersection;
  return {
    jaccard: intersection / union,
    containment: intersection / minSize,
  };
}

function minIsoDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a <= b ? a : b;
}

function maxIsoDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function mergeIntoEntry(target, incoming) {
  target.created = minIsoDate(target.created, incoming.created);
  target.last = maxIsoDate(target.last, incoming.last);
  if (!target.project64 && incoming.project64) target.project64 = incoming.project64;
  if (incoming.text.length > target.text.length) {
    target.text = incoming.text;
    target.features = incoming.features;
  }
  target.hasMetadata = target.hasMetadata || incoming.hasMetadata;
}

export function deduplicateFailureEntries(rawEntries, options = {}) {
  const {
    maxAgeDays = null,
    maxEntries = null,
    similarityThreshold = 0.55,
    exactOnly = false,
    now = new Date(),
  } = options;

  const byKey = new Map();
  let exactDuplicateCount = 0;

  for (const raw of rawEntries) {
    const parsed = decodeFailureEntry(raw);
    if (!parsed.text) continue;
    const key = normalizeFailureKey(parsed.text);
    const existing = byKey.get(key);
    const enriched = { ...parsed, features: featureTokens(parsed.text) };
    if (!existing) {
      byKey.set(key, enriched);
      continue;
    }
    exactDuplicateCount++;
    mergeIntoEntry(existing, enriched);
  }

  let uniqueList = [...byKey.values()];
  let nearDuplicateCount = 0;

  if (!exactOnly && typeof similarityThreshold === "number" && similarityThreshold > 0 && similarityThreshold < 1) {
    const survivors = [];
    const inverted = new Map();

    for (const candidate of uniqueList) {
      if (candidate.features.size < 5) {
        survivors.push(candidate);
        continue;
      }
      const candidateHits = new Map();
      for (const feat of candidate.features) {
        const postings = inverted.get(feat);
        if (!postings) continue;
        for (const idx of postings) {
          candidateHits.set(idx, (candidateHits.get(idx) ?? 0) + 1);
        }
      }

      let bestIdx = -1;
      let bestScore = 0;
      for (const [idx, shared] of candidateHits) {
        if (shared < 4) continue;
        const target = survivors[idx];
        if (candidate.project64 && target.project64 && candidate.project64 !== target.project64) continue;
        const { jaccard, containment } = similarityScore(candidate.features, target.features);
        const effective = Math.max(jaccard, containment * 0.82);
        if (effective >= similarityThreshold && effective > bestScore) {
          bestScore = effective;
          bestIdx = idx;
        }
      }

      if (bestIdx >= 0) {
        nearDuplicateCount++;
        const target = survivors[bestIdx];
        const prevSize = target.features.size;
        mergeIntoEntry(target, candidate);
        if (target.features.size !== prevSize) {
          for (const feat of target.features) {
            let list = inverted.get(feat);
            if (!list) {
              list = [];
              inverted.set(feat, list);
            }
            if (!list.includes(bestIdx)) list.push(bestIdx);
          }
        }
      } else {
        const newIdx = survivors.length;
        survivors.push(candidate);
        for (const feat of candidate.features) {
          let list = inverted.get(feat);
          if (!list) {
            list = [];
            inverted.set(feat, list);
          }
          list.push(newIdx);
        }
      }
    }
    uniqueList = survivors;
  }

  let kept = uniqueList;
  let agedOutCount = 0;
  if (typeof maxAgeDays === "number" && Number.isFinite(maxAgeDays) && maxAgeDays > 0) {
    const cutoffMs = now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000;
    const cutoffIso = new Date(cutoffMs).toISOString().slice(0, 10);
    const beforeAge = kept.length;
    kept = kept.filter((entry) => {
      const ref = entry.last || entry.created;
      return !ref || ref >= cutoffIso;
    });
    agedOutCount = beforeAge - kept.length;
  }

  let cappedCount = 0;
  if (typeof maxEntries === "number" && Number.isFinite(maxEntries) && maxEntries > 0 && kept.length > maxEntries) {
    cappedCount = kept.length - maxEntries;
    kept = kept.slice(-maxEntries);
  }

  const encodedEntries = kept.map((entry) => (entry.hasMetadata ? encodeFailureEntry(entry) : entry.text));
  const duplicateCount = exactDuplicateCount + nearDuplicateCount;
  return {
    entries: encodedEntries,
    originalCount: rawEntries.length,
    uniqueCount: uniqueList.length,
    keptCount: encodedEntries.length,
    duplicateCount,
    exactDuplicateCount,
    nearDuplicateCount,
    agedOutCount,
    cappedCount,
  };
}

function sha256(bufOrStr) {
  return createHash("sha256").update(bufOrStr).digest("hex");
}

async function listPrunableSidecars(memoryDir, keepRecovery = 2, keepRetired = 0) {
  let names;
  try {
    names = await fs.readdir(memoryDir);
  } catch (err) {
    if (err?.code === "ENOENT") return { toDelete: [], kept: [], totalBytes: 0, reclaimableBytes: 0 };
    throw err;
  }

  const groups = new Map();
  let totalBytes = 0;
  for (const name of names) {
    const match = name.match(SIDECAR_RE);
    if (!match) continue;
    const fullPath = path.join(memoryDir, name);
    let stat;
    try {
      stat = await fs.lstat(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    totalBytes += stat.size;
    const groupKey = `${match[1].toLowerCase()}:${match[2].toLowerCase()}`;
    const list = groups.get(groupKey) ?? [];
    list.push({ name, fullPath, kind: match[2].toLowerCase(), size: stat.size, mtimeMs: stat.mtimeMs });
    groups.set(groupKey, list);
  }

  const toDelete = [];
  const kept = [];
  for (const list of groups.values()) {
    list.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    const limit = list[0]?.kind === "recovery" ? Math.max(0, keepRecovery) : Math.max(0, keepRetired);
    for (let i = 0; i < list.length; i++) {
      if (i < limit) kept.push(list[i]);
      else toDelete.push(list[i]);
    }
  }

  const reclaimableBytes = toDelete.reduce((sum, item) => sum + item.size, 0);
  return { toDelete, kept, totalBytes, reclaimableBytes };
}

async function resolveDefaultMemoryDir() {
  const agentRoot = process.env.PI_CODING_AGENT_DIR
    ? path.resolve(process.env.PI_CODING_AGENT_DIR)
    : path.join(os.homedir(), ".pi", "agent");
  const defaultStoreDir = path.join(agentRoot, "pi-hermes-memory");
  try {
    const rawCfg = JSON.parse(await fs.readFile(path.join(defaultStoreDir, "config.json"), "utf-8"));
    if (typeof rawCfg?.memoryDir === "string" && rawCfg.memoryDir.trim()) {
      const configured = rawCfg.memoryDir.trim().replace(/^~(?=$|\/|\\)/, os.homedir());
      return path.resolve(configured);
    }
  } catch {
    // ignore missing or unreadable config.json
  }
  try {
    const st = await fs.stat(defaultStoreDir);
    if (st.isDirectory()) return defaultStoreDir;
  } catch {
    // fall back to ~/.hermes/memories
  }
  return path.join(os.homedir(), ".hermes", "memories");
}

export async function cleanupFailuresDir(options = {}) {
  const memoryDir = path.resolve(options.memoryDir ?? (await resolveDefaultMemoryDir()));
  const apply = Boolean(options.apply);
  const keepRecovery = options.keepRecovery ?? 2;
  const keepRetired = options.keepRetired ?? 0;
  const maxAgeDays = options.maxAgeDays ?? null;
  const maxEntries = options.maxEntries ?? null;
  const similarityThreshold = options.similarityThreshold ?? 0.55;
  const exactOnly = Boolean(options.exactOnly);
  const failuresPath = path.join(memoryDir, "failures.md");

  let rawBuffer = Buffer.alloc(0);
  let fileExists = true;
  try {
    rawBuffer = await fs.readFile(failuresPath);
  } catch (err) {
    if (err?.code === "ENOENT") fileExists = false;
    else throw err;
  }

  const beforeSha256 = fileExists ? sha256(rawBuffer) : null;
  const content = rawBuffer.toString("utf-8");
  const rawEntries = content.trim()
    ? content.split(ENTRY_DELIMITER).map((e) => e.trim()).filter(Boolean)
    : [];

  const dedup = deduplicateFailureEntries(rawEntries, {
    maxAgeDays,
    maxEntries,
    similarityThreshold,
    exactOnly,
  });
  const nextContent = dedup.entries.length > 0 ? dedup.entries.join(ENTRY_DELIMITER) : "";
  const nextBuffer = Buffer.from(nextContent, "utf-8");
  const afterSha256 = fileExists ? sha256(nextBuffer) : null;
  const failuresChanged = fileExists && beforeSha256 !== afterSha256;

  const sidecars = await listPrunableSidecars(memoryDir, keepRecovery, keepRetired);

  const timestampSlug = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.resolve(
    options.backupDir ?? path.join(memoryDir, ".backups", `failures-cleanup-${timestampSlug}`),
  );

  const summary = {
    mode: apply ? "apply" : "dry-run",
    memoryDir,
    failuresPath,
    fileExists,
    beforeBytes: rawBuffer.byteLength,
    afterBytes: fileExists ? nextBuffer.byteLength : 0,
    savedFailuresBytes: fileExists ? rawBuffer.byteLength - nextBuffer.byteLength : 0,
    originalEntries: dedup.originalCount,
    uniqueEntries: dedup.uniqueCount,
    keptEntries: dedup.keptCount,
    duplicateEntriesRemoved: dedup.duplicateCount,
    exactDuplicateEntriesRemoved: dedup.exactDuplicateCount,
    nearDuplicateEntriesRemoved: dedup.nearDuplicateCount,
    agedOutEntriesRemoved: dedup.agedOutCount,
    cappedEntriesRemoved: dedup.cappedCount,
    sidecarTotalBytes: sidecars.totalBytes,
    sidecarReclaimableBytes: sidecars.reclaimableBytes,
    sidecarDeleteCount: sidecars.toDelete.length,
    sidecarKeepCount: sidecars.kept.length,
    backupDir: apply && (failuresChanged || sidecars.toDelete.length > 0) ? backupDir : null,
    beforeSha256,
    afterSha256,
  };

  if (!apply || (!failuresChanged && sidecars.toDelete.length === 0)) {
    return summary;
  }

  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (fileExists) {
    await fs.writeFile(path.join(backupDir, "failures.md.bak"), rawBuffer, { mode: 0o600 });
  }
  await fs.writeFile(
    path.join(backupDir, "manifest.json"),
    `${JSON.stringify({ ...summary, prunedSidecars: sidecars.toDelete.map((s) => s.name) }, null, 2)}\n`,
    { mode: 0o600 },
  );

  if (failuresChanged) {
    const tmpDir = await fs.mkdtemp(path.join(memoryDir, ".tmp-cleanup-"));
    const tmpFile = path.join(tmpDir, "failures.md.tmp");
    try {
      await fs.writeFile(tmpFile, nextBuffer, { mode: 0o600 });
      const verifyBuffer = await fs.readFile(failuresPath);
      if (sha256(verifyBuffer) !== beforeSha256) {
        throw new Error(`Aborting cleanup: ${failuresPath} was modified concurrently during backup.`);
      }
      await fs.rename(tmpFile, failuresPath);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  for (const item of sidecars.toDelete) {
    try {
      await fs.unlink(item.fullPath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  return summary;
}

function parseCliArgs(argv) {
  const opts = {
    memoryDir: undefined,
    backupDir: undefined,
    projectsDir: undefined,
    allProjects: false,
    apply: false,
    keepRecovery: 2,
    keepRetired: 0,
    maxAgeDays: null,
    maxEntries: null,
    similarityThreshold: 0.55,
    exactOnly: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--dry-run") opts.apply = false;
    else if (arg === "--exact-only") opts.exactOnly = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--all-projects") opts.allProjects = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--memory-dir") opts.memoryDir = argv[++i];
    else if (arg === "--backup-dir") opts.backupDir = argv[++i];
    else if (arg === "--projects-dir") opts.projectsDir = argv[++i];
    else if (arg === "--keep-recovery") opts.keepRecovery = Number(argv[++i]);
    else if (arg === "--keep-retired") opts.keepRetired = Number(argv[++i]);
    else if (arg === "--max-age-days") opts.maxAgeDays = Number(argv[++i]);
    else if (arg === "--max-entries") opts.maxEntries = Number(argv[++i]);
    else if (arg === "--similarity") opts.similarityThreshold = Number(argv[++i]);
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return opts;
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB (${bytes.toLocaleString("en-US")} B)`;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: node scripts/cleanup-failures-memory.mjs [options]",
        "",
        "Options:",
        "  --dry-run             Report savings without modifying files (default)",
        "  --apply               Write backup + deduplicate failures.md + prune sidecars",
        "  --memory-dir <dir>    Target memory directory (default: ~/.hermes/memories)",
        "  --all-projects        Also scan ~/.pi/agent/projects-memory/* (or --projects-dir)",
        "  --projects-dir <dir>  Custom projects-memory root directory",
        "  --backup-dir <dir>    Explicit backup directory (only with single --memory-dir)",
        "  --similarity <0..1>   Near-duplicate Jaccard/containment threshold (default: 0.55)",
        "  --exact-only          Disable near-duplicate merging; merge normalized exact matches only",
        "  --keep-recovery <N>   Keep newest N .recovery-* sidecars per file (default: 2)",
        "  --keep-retired <N>    Keep newest N .retired-* sidecars per file (default: 0)",
        "  --max-age-days <N>    Optional: drop entries unreferenced for > N days",
        "  --max-entries <N>     Optional: retain only newest N unique entries",
        "  --json                Emit machine-readable JSON summary",
      ].join("\n"),
    );
    return;
  }

  const dirs = [opts.memoryDir ?? (await resolveDefaultMemoryDir())];
  if (opts.allProjects) {
    const projectsRoot = path.resolve(opts.projectsDir ?? path.join(os.homedir(), ".pi", "agent", "projects-memory"));
    try {
      const children = await fs.readdir(projectsRoot, { withFileTypes: true });
      for (const child of children) {
        if (child.isDirectory()) dirs.push(path.join(projectsRoot, child.name));
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  const results = [];
  for (const dir of dirs) {
    const summary = await cleanupFailuresDir({
      memoryDir: dir,
      backupDir: dirs.length === 1 ? opts.backupDir : undefined,
      apply: opts.apply,
      keepRecovery: opts.keepRecovery,
      keepRetired: opts.keepRetired,
      maxAgeDays: opts.maxAgeDays,
      maxEntries: opts.maxEntries,
      similarityThreshold: opts.similarityThreshold,
      exactOnly: opts.exactOnly,
    });
    results.push(summary);
  }

  if (opts.json) {
    console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
    return;
  }

  for (const r of results) {
    console.log(`[${r.mode.toUpperCase()}] ${r.memoryDir}`);
    console.log(
      `  failures.md: ${r.originalEntries} -> ${r.keptEntries} entries `
      + `(-${r.exactDuplicateEntriesRemoved} exact, -${r.nearDuplicateEntriesRemoved} near-dup`
      + `${r.agedOutEntriesRemoved ? `, -${r.agedOutEntriesRemoved} aged` : ""}`
      + `${r.cappedEntriesRemoved ? `, -${r.cappedEntriesRemoved} capped` : ""}), `
      + `${formatMiB(r.beforeBytes)} -> ${formatMiB(r.afterBytes)} (saved ${formatMiB(r.savedFailuresBytes)})`,
    );
    console.log(
      `  sidecars:    prune ${r.sidecarDeleteCount} file(s), keep ${r.sidecarKeepCount}, `
      + `reclaim ${formatMiB(r.sidecarReclaimableBytes)} of ${formatMiB(r.sidecarTotalBytes)}`,
    );
    if (r.backupDir) console.log(`  backup:      ${r.backupDir}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
