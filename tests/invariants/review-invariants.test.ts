import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { setupBackgroundReview } from "../../src/handlers/background-review.js";
import { setupSessionFlush } from "../../src/handlers/session-flush.js";
import { setupCorrectionDetector } from "../../src/handlers/correction-detector.js";
import { runDirectMemoryCompletion, type DirectReviewResult } from "../../src/handlers/review-memory-ops.js";
import type { MemoryConfig } from "../../src/types.js";

// Dec 4 2026 macbook incident shape: three Markdown stores of ~176/98/121 KB
// (policy-only, cap not enforced) and a 2,488-part branch where 2,109 parts
// were tool results.
const KB = 1024;
const AGY_SAFE_PROMPT_BYTES = 180 * KB;
const CONFIGURED_BUDGET = 64 * KB;

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

function storeEntries(prefix: string, totalBytes: number): string[] {
  const entries: string[] = [];
  let size = 0;
  for (let i = 0; size < totalBytes; i++) {
    const entry = `${prefix} 条目 ${i}：部署脚本在 host-${i % 50} 上需要 --flag-${i % 7}，见 runbook ${"细节".repeat(60)}`;
    entries.push(entry);
    size += bytes(entry) + 3;
  }
  return entries;
}

const bigStore = {
  getMemoryEntries: () => [
    ...storeEntries("memory", 176 * KB),
    "litellm proxy rejects requests over 10MB; split payloads for the zebra-uploader",
  ],
  getUserEntries: () => storeEntries("user", 98 * KB),
} as any;
const bigProjectStore = { getMemoryEntries: () => storeEntries("project", 121 * KB) } as any;

let entryCounter = 0;
function msg(role: string, text: string, extra: Record<string, unknown> = {}) {
  entryCounter++;
  return {
    type: "message",
    id: `e${entryCounter}`,
    message: { role, content: [{ type: "text", text }], timestamp: entryCounter, ...extra },
  };
}

function incidentBranch(turns = 125): any[] {
  const branch: any[] = [];
  for (let t = 0; t < turns; t++) {
    branch.push(msg("user", `user turn ${t}: please continue the zebra-uploader work`));
    for (let k = 0; k < 17; k++) {
      branch.push(msg("assistant", `assistant step ${t}.${k}`, { content: [{ type: "toolCall", id: `c${t}.${k}`, name: "bash", arguments: {} }, { type: "text", text: `assistant step ${t}.${k}` }] }));
      branch.push(msg("toolResult", `TOOL_OUTPUT_${t}_${k} ${"x".repeat(480)}`));
    }
    branch.push(msg("assistant", `assistant summary for turn ${t}`));
  }
  return branch;
}

function baseConfig(overrides: Record<string, unknown> = {}): MemoryConfig {
  return {
    reviewEnabled: true,
    reviewTransport: "direct",
    nudgeInterval: 1,
    nudgeToolCalls: 1000,
    reviewRecentMessages: 0,
    flushMinTurns: 1,
    flushRecentMessages: 0,
    flushOnCompact: true,
    flushOnShutdown: true,
    flushCompactTimeoutMs: 60_000,
    memoryMode: "policy-only",
    memoryCharLimit: 5000,
    userCharLimit: 5000,
    projectCharLimit: 5000,
    correctionDetection: true,
    llmModelOverride: "p1/m1",
    llmFallbackModels: ["p2/m2"],
    ...overrides,
  } as unknown as MemoryConfig;
}

function mockPi(execImpl?: (args: string[]) => { code: number; stdout?: string; stderr?: string }) {
  const handlers: Record<string, Function[]> = {};
  const execPrompts: { args: string[]; prompt: string }[] = [];
  const pi = {
    on(event: string, handler: Function) {
      (handlers[event] ??= []).push(handler);
    },
    async exec(_command: string, args: string[]) {
      const ref = args.at(-1)!;
      const prompt = ref.startsWith("@") ? readFileSync(ref.slice(1), "utf-8") : ref;
      execPrompts.push({ args, prompt });
      return execImpl ? execImpl(args) : { code: 0, stdout: "", stderr: "" };
    },
    registerTool() {},
    registerCommand() {},
  } as any;
  return { pi, handlers, execPrompts };
}

function ctxFor(branch: any[], notes: string[] = []) {
  return {
    cwd: "/tmp",
    model: undefined,
    sessionManager: { getBranch: () => branch },
    ui: { notify: (m: string) => notes.push(m) },
  } as any;
}

async function fireReview(
  handlers: Record<string, Function[]>,
  branch: any[],
  notes: string[] = [],
) {
  for (let i = 0; i < 3; i++) for (const h of handlers.message_end ?? []) await h({ message: { role: "user" } }, {});
  const last = [...branch].reverse().find((e) => e.message?.role === "assistant");
  for (const h of handlers.turn_end ?? []) await h({ message: last?.message }, ctxFor(branch, notes));
}

function conversationSection(prompt: string): string {
  const marker = prompt.lastIndexOf("--- Conversation");
  return marker < 0 ? "" : prompt.slice(marker);
}

describe("invariant (a): review/flush/correction prompts stay within a byte budget", () => {
  beforeEach(() => { entryCounter = 0; });

  async function captureReview(config: MemoryConfig) {
    const { pi, handlers } = mockPi();
    const sent: { systemPrompt: string; userPrompt: string }[] = [];
    const settled = Promise.withResolvers<void>();
    setupBackgroundReview(pi, bigStore, bigProjectStore, config, {
      deps: {
        runDirectReview: async (_ctx, _s, _p, options) => {
          sent.push({ systemPrompt: options.systemPrompt, userPrompt: options.userPrompt });
          return { ok: true, appliedCount: 0 } as DirectReviewResult;
        },
        onReviewSettled: () => settled.resolve(),
      },
    });
    await fireReview(handlers, incidentBranch());
    await settled.promise;
    return sent;
  }

  it("background review honors reviewPromptBudgetBytes", async () => {
    const [call] = await captureReview(baseConfig({ reviewPromptBudgetBytes: CONFIGURED_BUDGET }));
    const total = bytes(call.systemPrompt) + bytes(call.userPrompt);
    assert.ok(total <= CONFIGURED_BUDGET, `review prompt ${total} B > budget ${CONFIGURED_BUDGET} B`);
  });

  it("background review default stays under the 192,000-byte agy single-prompt limit", async () => {
    const [call] = await captureReview(baseConfig());
    const total = bytes(call.systemPrompt) + bytes(call.userPrompt);
    assert.ok(total <= AGY_SAFE_PROMPT_BYTES, `default review prompt ${total} B > ${AGY_SAFE_PROMPT_BYTES} B`);
  });

  it("budgeting keeps the memory entry relevant to the conversation", async () => {
    const [call] = await captureReview(baseConfig({ reviewPromptBudgetBytes: CONFIGURED_BUDGET }));
    assert.match(call.userPrompt, /zebra-uploader/);
    assert.match(call.userPrompt, /litellm proxy rejects requests over 10MB/);
  });

  it("subprocess review prompt honors the same budget", async () => {
    const { pi, handlers, execPrompts } = mockPi();
    const settled = Promise.withResolvers<void>();
    setupBackgroundReview(pi, bigStore, bigProjectStore, baseConfig({ reviewTransport: "subprocess", reviewPromptBudgetBytes: CONFIGURED_BUDGET }), {
      deps: { onReviewSettled: () => settled.resolve() },
    });
    await fireReview(handlers, incidentBranch());
    await settled.promise;
    assert.ok(execPrompts.length >= 1);
    const size = bytes(execPrompts[0].prompt);
    assert.ok(size <= CONFIGURED_BUDGET, `subprocess prompt ${size} B > ${CONFIGURED_BUDGET} B`);
  });

  it("compact flush prompt honors the budget", async () => {
    const { pi, handlers } = mockPi();
    const sent: string[] = [];
    setupSessionFlush(pi, bigStore, bigProjectStore, baseConfig({ reviewPromptBudgetBytes: CONFIGURED_BUDGET }), null, null, {
      runDirectMemoryCompletion: async (_ctx, _s, _p, options) => {
        sent.push(options.systemPrompt + options.userPrompt);
        return { ok: true, appliedCount: 0 };
      },
    });
    for (const h of handlers.message_end ?? []) await h({ message: { role: "user" } }, {});
    for (const h of handlers.session_before_compact ?? []) await h({ signal: undefined }, ctxFor(incidentBranch()));
    assert.equal(sent.length, 1);
    assert.ok(bytes(sent[0]) <= CONFIGURED_BUDGET, `flush prompt ${bytes(sent[0])} B > ${CONFIGURED_BUDGET} B`);
  });

  it("correction-save prompt honors the budget", async () => {
    const { pi, handlers } = mockPi();
    const sent: string[] = [];
    setupCorrectionDetector(pi, bigStore, bigProjectStore, baseConfig({ reviewPromptBudgetBytes: CONFIGURED_BUDGET }), null, null, {
      runDirectMemoryCompletion: async (_ctx, _s, _p, options) => {
        sent.push(options.systemPrompt + options.userPrompt);
        return { ok: true, appliedCount: 0 };
      },
    });
    const correction = { role: "user", content: [{ type: "text", text: "No, that's wrong — always use pnpm, not npm" }] };
    for (const h of handlers.message_end ?? []) await h({ message: correction }, {});
    const branch = incidentBranch(3);
    for (const h of handlers.turn_end ?? []) await h({ message: branch.at(-1).message }, { ...ctxFor(branch), signal: undefined });
    assert.equal(sent.length, 1);
    assert.ok(bytes(sent[0]) <= CONFIGURED_BUDGET, `correction prompt ${bytes(sent[0])} B > ${CONFIGURED_BUDGET} B`);
  });
});

describe("invariant (b): tool results are excluded or bounded and roles are labeled truthfully", () => {
  beforeEach(() => { entryCounter = 0; });

  it("never labels toolResult or system content as [ASSISTANT] and bounds tool output", async () => {
    const { pi, handlers } = mockPi();
    let userPrompt = "";
    const settled = Promise.withResolvers<void>();
    setupBackgroundReview(pi, { getMemoryEntries: () => [], getUserEntries: () => [] } as any, null, baseConfig({ reviewPromptBudgetBytes: 10 * 1024 * 1024 }), {
      deps: {
        runDirectReview: async (_c, _s, _p, o) => { userPrompt = o.userPrompt; return { ok: true, appliedCount: 0 }; },
        onReviewSettled: () => settled.resolve(),
      },
    });
    const branch = [
      ...incidentBranch(2),
      msg("system", "SYSTEM_NOTICE_TEXT"),
      msg("user", "final question"),
      msg("assistant", "final answer"),
    ];
    await fireReview(handlers, branch);
    await settled.promise;
    const convo = conversationSection(userPrompt);
    assert.doesNotMatch(convo, /\[ASSISTANT\]: TOOL_OUTPUT_/, "tool output is attributed to the assistant");
    assert.doesNotMatch(convo, /\[ASSISTANT\]: SYSTEM_NOTICE_TEXT/, "system notice is attributed to the assistant");
    const toolBytes = [...convo.matchAll(/TOOL_OUTPUT_\S+[^\n]*/g)].reduce((n, m) => n + bytes(m[0]), 0);
    assert.ok(toolBytes <= 0.1 * bytes(convo), `tool output is ${toolBytes} of ${bytes(convo)} conversation bytes`);
    assert.match(convo, /\[USER\]: final question/);
    assert.match(convo, /\[ASSISTANT\]: final answer/);
  });
});

describe("invariant (c): already-reviewed and pre-compaction messages are not re-sent", () => {
  beforeEach(() => { entryCounter = 0; });

  function harness() {
    const { pi, handlers } = mockPi();
    const prompts: string[] = [];
    let settled = Promise.withResolvers<void>();
    setupBackgroundReview(pi, { getMemoryEntries: () => [], getUserEntries: () => [] } as any, null, baseConfig({ reviewPromptBudgetBytes: 10 * 1024 * 1024 }), {
      deps: {
        runDirectReview: async (_c, _s, _p, o) => { prompts.push(o.userPrompt); return { ok: true, appliedCount: 0 }; },
        onReviewSettled: () => { settled.resolve(); },
      },
    });
    return {
      prompts,
      async review(branch: any[]) {
        settled = Promise.withResolvers<void>();
        await fireReview(handlers, branch);
        await settled.promise;
      },
    };
  }

  it("a second review sends only messages after the previous review's cursor", async () => {
    const h = harness();
    const branch = [msg("user", "OLD_A"), msg("assistant", "OLD_B"), msg("user", "OLD_C"), msg("assistant", "OLD_D")];
    await h.review(branch);
    branch.push(msg("user", "NEW_E"), msg("assistant", "NEW_F"), msg("user", "NEW_G"), msg("assistant", "NEW_H"));
    await h.review(branch);
    assert.equal(h.prompts.length, 2);
    const second = conversationSection(h.prompts[1]);
    assert.match(second, /NEW_E/);
    assert.doesNotMatch(second, /OLD_[ABCD]/, "already-reviewed messages were re-sent");
  });

  it("messages summarized by a compaction are not re-sent", async () => {
    const h = harness();
    const branch = [
      msg("user", "PRE_1"), msg("assistant", "PRE_2"), msg("user", "PRE_3"), msg("assistant", "PRE_4"),
      { type: "compaction", id: "cmp", summary: "summary of PRE", firstKeptEntryId: "e4" },
      msg("user", "POST_1"), msg("assistant", "POST_2"), msg("user", "POST_3"), msg("assistant", "POST_4"),
    ];
    await h.review(branch);
    const convo = conversationSection(h.prompts[0]);
    assert.match(convo, /POST_1/);
    assert.doesNotMatch(convo, /PRE_[123]/, "pre-compaction messages were re-sent");
  });
});

describe("invariant (d): fallback-chain failure reports keep every model's error, primary first", () => {
  function twoModelCtx() {
    const m1 = { id: "m1", provider: "p1", api: "openai-completions", reasoning: false } as Model<Api>;
    const m2 = { id: "m2", provider: "p2", api: "openai-completions", reasoning: false } as Model<Api>;
    return {
      model: undefined,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "k" }),
        getAll: () => [m1, m2],
        getAvailable: () => [m1, m2],
      },
    } as never;
  }
  const options = { userPrompt: "u", systemPrompt: "s", config: { llmModelOverride: "p1/m1", llmFallbackModels: ["p2/m2"] } };

  it("reports both provider errors in chain order", async () => {
    const complete = async (model: Model<Api>) => {
      throw new Error(model.id === "m1" ? "PRIMARY_UPSTREAM_502" : "FALLBACK_SSL_EOF");
    };
    const result = await runDirectMemoryCompletion(twoModelCtx(), null as never, null, options, null, null, { completeSimple: complete as never });
    assert.equal(result.ok, false);
    const error = result.error ?? "";
    assert.match(error, /PRIMARY_UPSTREAM_502/, "primary failure was overwritten by the fallback's");
    assert.match(error, /FALLBACK_SSL_EOF/);
    assert.ok(error.indexOf("PRIMARY_UPSTREAM_502") < error.indexOf("FALLBACK_SSL_EOF"), "primary is not reported first");
    assert.match(error, /p1\/m1/);
    assert.match(error, /p2\/m2/);
  });

  it("a primary per-model timeout is named in the report, not swallowed as a caller abort", async () => {
    const complete = async (model: Model<Api>) => {
      if (model.id === "m1") return { stopReason: "aborted" };
      throw new Error("FALLBACK_SSL_EOF");
    };
    const result = await runDirectMemoryCompletion(twoModelCtx(), null as never, null, options, null, null, { completeSimple: complete as never });
    assert.notEqual(result.fallbackReason, "aborted");
    assert.match(result.error ?? "", /p1\/m1[^|]*(timed out|aborted)/);
    assert.match(result.error ?? "", /FALLBACK_SSL_EOF/);
  });

  it("a fallback timeout after a primary provider error is still surfaced", async () => {
    const complete = async (model: Model<Api>) => {
      if (model.id === "m1") throw new Error("PRIMARY_UPSTREAM_502");
      return { stopReason: "aborted" };
    };
    const result = await runDirectMemoryCompletion(twoModelCtx(), null as never, null, options, null, null, { completeSimple: complete as never });
    assert.notEqual(result.fallbackReason, "aborted", "the review would end silently");
    assert.match(result.error ?? "", /PRIMARY_UPSTREAM_502/);
  });
});

describe("invariant (e): subprocess transport walks the fallback chain", () => {
  beforeEach(() => { entryCounter = 0; });

  it("retries the child with llmFallbackModels after the primary child fails", async () => {
    const models: string[] = [];
    const { pi, handlers } = mockPi((args) => {
      const model = args[args.indexOf("--model") + 1];
      models.push(model);
      return model === "p1/m1"
        ? { code: 1, stderr: "[pi-hermes-memory] child timed out after 120000ms" }
        : { code: 0, stdout: "Saved memory" };
    });
    const notes: string[] = [];
    const settled = Promise.withResolvers<void>();
    setupBackgroundReview(pi, { getMemoryEntries: () => [], getUserEntries: () => [] } as any, null, baseConfig({ reviewTransport: "subprocess" }), {
      deps: { onReviewSettled: () => settled.resolve() },
    });
    await fireReview(handlers, incidentBranch(2), notes);
    await settled.promise;
    assert.deepEqual(models, ["p1/m1", "p2/m2"]);
    assert.ok(!notes.some((n) => /failed in both transports/.test(n)), notes.join("\n"));
  });
});

describe("invariant (f): 2A BM25 failures.md retrieval stays within budget and exposes relevant failure memories", () => {
  beforeEach(() => { entryCounter = 0; });

  it("retrieves relevant failure entries within the 64 KiB budget so review does not re-add existing quirks", async () => {
    const { pi, handlers } = mockPi();
    let capturedSystem = "";
    let capturedUser = "";
    const settled = Promise.withResolvers<void>();
    const storeWithFailures = {
      ...bigStore,
      getAllFailureEntries: () => [
        ...storeEntries("failure", 400 * KB),
        "[tool-quirk] zebra-uploader times out on chunk sizes above 8MB over Tailscale — Failed: 10MB upload hung",
      ],
    } as any;
    setupBackgroundReview(pi, storeWithFailures, bigProjectStore, baseConfig({ reviewPromptBudgetBytes: CONFIGURED_BUDGET }), {
      deps: {
        runDirectReview: async (_ctx, _s, _p, options) => {
          capturedSystem = options.systemPrompt;
          capturedUser = options.userPrompt;
          return { ok: true, appliedCount: 0 } as DirectReviewResult;
        },
        onReviewSettled: () => settled.resolve(),
      },
    });
    await fireReview(handlers, incidentBranch(10));
    await settled.promise;
    const total = bytes(capturedSystem) + bytes(capturedUser);
    assert.ok(total <= CONFIGURED_BUDGET, `prompt with failures ${total} B > budget ${CONFIGURED_BUDGET} B`);
    assert.match(capturedUser, /--- Current Failure Memories ---/);
    assert.match(capturedUser, /zebra-uploader times out on chunk sizes above 8MB/);
  });
});

describe("invariant (g): 3A caller-scoped GLM CoT disable via onPayload without mutating non-GLM providers", async () => {
  const { buildDirectReviewCompletionOptions } = await import("../../src/handlers/review-memory-ops.js");

  it("attaches extra_body.thinking.type=disabled on OpenAI-compatible GLM reasoning models when thinking is off", () => {
    const glmProxyModel = {
      id: "glm-latest",
      provider: "litellm",
      api: "openai-completions",
      baseUrl: "http://100.64.0.5:4000/v1",
      reasoning: true,
    } as Model<Api>;
    const opts = buildDirectReviewCompletionOptions(
      glmProxyModel,
      { apiKey: "k", headers: undefined, env: undefined },
      "off",
      new AbortController().signal,
      undefined,
    ) as { reasoning?: string; onPayload?: (payload: unknown) => unknown };
    assert.equal(opts.reasoning, undefined);
    assert.equal(typeof opts.onPayload, "function");
    const payload: Record<string, unknown> = { model: "glm-latest", messages: [] };
    const updated = opts.onPayload!(payload) as Record<string, unknown>;
    assert.deepEqual(updated.extra_body, { thinking: { type: "disabled" } });
  });

  it("attaches top-level thinking.type=disabled on direct Z.ai / zai compat models and leaves OpenAI models untouched", () => {
    const zaiModel = {
      id: "glm-5.4",
      provider: "zai",
      api: "openai-completions",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      reasoning: true,
      compat: { thinkingFormat: "zai" },
    } as unknown as Model<Api>;
    const zaiOpts = buildDirectReviewCompletionOptions(
      zaiModel,
      { apiKey: "k", headers: undefined, env: undefined },
      undefined,
      new AbortController().signal,
      undefined,
    ) as { onPayload?: (payload: unknown) => unknown };
    const zaiUpdated = zaiOpts.onPayload!({ model: "glm-5.4", messages: [] }) as Record<string, unknown>;
    assert.deepEqual(zaiUpdated.thinking, { type: "disabled" });

    const openAiModel = {
      id: "gpt-5.2",
      provider: "openai",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      reasoning: true,
    } as Model<Api>;
    const openAiOpts = buildDirectReviewCompletionOptions(
      openAiModel,
      { apiKey: "k", headers: undefined, env: undefined },
      "off",
      new AbortController().signal,
      undefined,
    ) as { onPayload?: (payload: unknown) => unknown };
    const openAiPayload = { model: "gpt-5.2", messages: [] };
    assert.equal(openAiOpts.onPayload?.(openAiPayload), undefined);
    assert.deepEqual(openAiPayload, { model: "gpt-5.2", messages: [] });
  });
});

describe("invariant (h): 4B stateful antigravity-acp models are excluded from review fallback chains and child --no-extensions", async () => {
  const { getReviewModelChain, resolveReviewModels } = await import("../../src/handlers/review-memory-ops.js");
  const { resolveChildPiModel } = await import("../../src/handlers/pi-child-process.js");

  it("strips antigravity-acp/* from llmFallbackModels and resolveChildPiModel", () => {
    const chain = getReviewModelChain({
      llmModelOverride: "litellm/glm-latest",
      llmFallbackModels: ["antigravity-acp/gemini-4-argon", "litellm/minimax-m2.7"],
    });
    assert.deepEqual(chain, ["litellm/glm-latest", "litellm/minimax-m2.7"]);
    assert.equal(resolveChildPiModel({ provider: "antigravity-acp", id: "gemini-4-argon" }), undefined);
    assert.deepEqual(resolveChildPiModel({ provider: "litellm", id: "glm-latest" }), { provider: "litellm", id: "glm-latest" });

    const agyActive = { id: "gemini-4-argon", provider: "antigravity-acp", api: "antigravity-acp", reasoning: true } as unknown as Model<Api>;
    const resolved = resolveReviewModels(
      agyActive,
      { getAll: () => [agyActive] } as never,
      { llmModelOverride: "litellm/missing-model", llmFallbackModels: ["antigravity-acp/gemini-4-argon"] },
    );
    assert.deepEqual(resolved, []);
  });
});

describe("invariant (i): cleanup-failures-memory.mjs backs up before deduplicating and pruning sidecars", async () => {
  const fsPromises = await import("node:fs/promises");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const { cleanupFailuresDir, ENTRY_DELIMITER } = await import("../../scripts/cleanup-failures-memory.mjs");

  it("dry-run leaves files untouched and apply writes backup + deduplicates + prunes sidecars", async () => {
    const tmpRoot = await fsPromises.mkdtemp(pathMod.join(osMod.tmpdir(), "hermes-cleanup-test-"));
    try {
      const e1 = "[failure] #769 smoke fixtures must set role membership in source-machine and machines.list <!-- created=2026-10-05, last=2026-10-05 -->";
      const e2 = "[failure] #769 smoke fixtures must set role membership in source-machine and machines.list <!-- created=2026-10-01, last=2026-10-09, project64=cGktZ292ZXJuYW5jZQ -->";
      const e3 = "[tool-quirk] curl --noproxy '*' overrides --proxy on the same command line <!-- created=2026-10-06, last=2026-10-06 -->";
      const rawContent = [e1, e2, e3].join(ENTRY_DELIMITER);
      const failuresFile = pathMod.join(tmpRoot, "failures.md");
      await fsPromises.writeFile(failuresFile, rawContent, "utf-8");

      const sidecarRetired = pathMod.join(tmpRoot, ".failures.md.retired-1700000000000-11111111-1111-4111-8111-111111111111");
      const sidecarRecOld = pathMod.join(tmpRoot, ".failures.md.recovery-1700000000001-22222222-2222-4222-8222-222222222222");
      const sidecarRecNew = pathMod.join(tmpRoot, ".failures.md.recovery-1700000000002-33333333-3333-4333-8333-333333333333");
      await fsPromises.writeFile(sidecarRetired, "retired-data", "utf-8");
      await fsPromises.writeFile(sidecarRecOld, "old-recovery", "utf-8");
      await fsPromises.writeFile(sidecarRecNew, "new-recovery", "utf-8");
      await fsPromises.utimes(sidecarRecOld, 1000, 1000);
      await fsPromises.utimes(sidecarRecNew, 2000, 2000);

      const dry = await cleanupFailuresDir({ memoryDir: tmpRoot, apply: false, keepRecovery: 1, keepRetired: 0 });
      assert.equal(dry.mode, "dry-run");
      assert.equal(dry.originalEntries, 3);
      assert.equal(dry.keptEntries, 2);
      assert.equal(dry.sidecarDeleteCount, 2);
      assert.equal(await fsPromises.readFile(failuresFile, "utf-8"), rawContent);

      const applied = await cleanupFailuresDir({ memoryDir: tmpRoot, apply: true, keepRecovery: 1, keepRetired: 0 });
      assert.equal(applied.mode, "apply");
      assert.ok(applied.backupDir);
      const backupCopy = await fsPromises.readFile(pathMod.join(applied.backupDir!, "failures.md.bak"), "utf-8");
      assert.equal(backupCopy, rawContent);

      const cleaned = await fsPromises.readFile(failuresFile, "utf-8");
      const entries = cleaned.split(ENTRY_DELIMITER);
      assert.equal(entries.length, 2);
      assert.match(entries[0], /created=2026-10-01, last=2026-10-09, project64=cGktZ292ZXJuYW5jZQ/);

      const remainingFiles = await fsPromises.readdir(tmpRoot);
      assert.ok(remainingFiles.includes(pathMod.basename(sidecarRecNew)));
      assert.ok(!remainingFiles.includes(pathMod.basename(sidecarRecOld)));
      assert.ok(!remainingFiles.includes(pathMod.basename(sidecarRetired)));
    } finally {
      await fsPromises.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

