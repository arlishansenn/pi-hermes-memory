import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-index-sessions-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
process.env.PI_CODING_AGENT_DIR = root;
delete process.env.PI_CODING_AGENT_SESSION_DIR;

const { DEFAULT_CONFIG } = await import("../../src/config.js");
const { default: registerExtension } = await import("../../src/index.js");
const { registerIndexSessionsCommand } = await import("../../src/handlers/index-sessions.js");

const defaultGlobalDir = path.join(root, "pi-hermes-memory");
const cwd = path.join(root, "workspace");

let handlers: Record<string, Array<(event: any, ctx: any) => any>>;
let tools: Record<string, any>;
let commands: Record<string, any>;
let notifications: Array<{ text: string; level: string }>;
let ctx: any;

async function writeSessionFile(id: string, text: string): Promise<string> {
  const dir = path.join(root, "sessions", "workspace");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const timestamp = new Date().toISOString();
  await fs.writeFile(file, [
    { type: "session", id, timestamp, cwd },
    {
      type: "message",
      id: `${id}-m1`,
      parentId: null,
      timestamp,
      message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  return file;
}

function registerFullExtension() {
  registerExtension({
    on(event: string, handler: any) { (handlers[event] ??= []).push(handler); },
    registerTool(tool: any) { tools[tool.name] = tool; },
    registerCommand(name: string, options: any) { commands[name] = options; },
  } as any);
}

async function emit(event: string, data: any = {}) {
  let result: any;
  for (const handler of handlers[event] ?? []) result = (await handler(data, ctx)) ?? result;
  return result;
}

beforeEach(async () => {
  await fs.mkdir(cwd, { recursive: true });
  handlers = {};
  tools = {};
  commands = {};
  notifications = [];
  ctx = {
    cwd,
    hasUI: true,
    sessionManager: { getBranch: () => [], getSessionFile: () => undefined },
    ui: { notify: (text: string, level: string) => notifications.push({ text, level }) },
  };
});

afterEach(async () => {
  await emit("session_shutdown", { reason: "quit" });
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  for (const name of await fs.readdir(root)) {
    await fs.rm(path.join(root, name), { recursive: true, force: true });
  }
});

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
  else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
  await fs.rm(root, { recursive: true, force: true });
});

describe("/memory-index-sessions memoryDir resolution", () => {
  it("indexes into configured custom memoryDir and makes mid-session JSONL searchable without touching default pi-hermes-memory", async () => {
    const customDir = path.join(root, "shared-store");
    await fs.mkdir(customDir, { recursive: true });
    await fs.writeFile(path.join(root, "hermes-memory-config.json"), JSON.stringify({
      lazyInitialization: true,
      memoryDir: customDir,
      quickCheckOnOpen: false,
      reviewEnabled: false,
      correctionDetection: false,
      flushOnCompact: false,
      flushOnShutdown: false,
    }));

    await writeSessionFile("initial-session", "initial indexed conversation");
    registerFullExtension();
    await emit("session_start");

    const firstSearch = await tools.session_search.execute("s1", { query: "initial" }, undefined, undefined, ctx);
    assert.equal(firstSearch.details.count, 1);
    assert.equal(existsSync(path.join(customDir, "sessions.db")), true);
    assert.equal(existsSync(path.join(defaultGlobalDir, "sessions.db")), false);

    await writeSessionFile("late-session", "manual reindex target phrase");
    await commands["memory-index-sessions"].handler("", ctx);

    assert.equal(existsSync(path.join(defaultGlobalDir, "sessions.db")), false);
    assert.ok(notifications.some((item) => item.text.includes("Sessions indexed: 1")));

    const secondSearch = await tools.session_search.execute("s2", { query: "reindex" }, undefined, undefined, ctx);
    assert.equal(secondSearch.details.count, 1);
    assert.match(secondSearch.content[0].text, /manual reindex target phrase/);
  });

  it("normalizes relative memoryDir against AGENT_ROOT and redirects legacy memory dir to pi-hermes-memory", async () => {
    await writeSessionFile("direct-session", "direct handler invocation");

    let registeredCommand: any;
    const mockPi = {
      registerCommand(_name: string, options: any) { registeredCommand = options; },
    } as any;

    registerIndexSessionsCommand(mockPi, { ...DEFAULT_CONFIG, memoryDir: "relative-custom-store", quickCheckOnOpen: false });
    await registeredCommand.handler("", ctx);
    assert.equal(existsSync(path.join(root, "relative-custom-store", "sessions.db")), true);
    assert.equal(existsSync(path.join(defaultGlobalDir, "sessions.db")), false);

    registerIndexSessionsCommand(mockPi, { ...DEFAULT_CONFIG, memoryDir: path.join(root, "memory"), quickCheckOnOpen: false });
    await registeredCommand.handler("", ctx);
    assert.equal(existsSync(path.join(defaultGlobalDir, "sessions.db")), true);
    assert.equal(existsSync(path.join(root, "memory", "sessions.db")), false);
  });
});
