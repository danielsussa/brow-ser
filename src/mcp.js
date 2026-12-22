#!/usr/bin/env node
// MCP server (stdio, JSON-RPC 2.0 per line). Zero deps: the MCP SDK isn't
// worth its weight for 16 tools with no prompts or resources.
//
// Register it in the .mcp.json of the repo that uses the browser:
//   { "mcpServers": { "brow": { "command": "node", "args": ["<path>/src/mcp.js"] } } }
import { createInterface } from "node:readline";
import { Session, sessions, stopSession } from "./client.js";
import { STATE_DIR, sessionName } from "./paths.js";

// One connection per session. Each session is a separate daemon/Chrome/profile,
// so two agents (or two tasks) don't fight over the same tab.
const conns = new Map();
function conn(name) {
  const key = sessionName(name);
  let c = conns.get(key);
  if (!c) conns.set(key, (c = new Session(key)));
  return c;
}
const s = (desc, extra = {}) => ({ type: "string", description: desc, ...extra });
const b = (desc) => ({ type: "boolean", description: desc });
const n = (desc) => ({ type: "number", description: desc });

const REF = s("element ref: the sequential `id` or the stable `sid` from browser_snapshot");

const TOOLS = [
  {
    name: "browser_navigate",
    description: "Navigates the single tab to a URL and waits for the page to settle.",
    inputSchema: { type: "object", properties: { url: s("URL (accepts 'example.com')"), noWait: b("skip the settle wait") }, required: ["url"] },
    cmd: (a) => ["navigate", { url: a.url, noWait: a.noWait }],
  },
  {
    name: "browser_snapshot",
    description:
      "Page state for the agent: interactive elements (with a sequential id and a stable sid that survives re-renders) plus the visible text. Call this before clicking/typing.",
    inputSchema: { type: "object", properties: {} },
    cmd: () => ["snapshot", {}],
  },
  {
    name: "browser_click",
    description: "Clicks an element by ref. Uses the real mouse; falls back to JS dispatch if the point is covered.",
    inputSchema: { type: "object", properties: { ref: REF, noWait: b("skip the settle wait") }, required: ["ref"] },
    cmd: (a) => ["click", { ref: a.ref, noWait: a.noWait }],
  },
  {
    name: "browser_click_label",
    description: "Clicks the element whose label matches the regex. Among ties it prefers the shortest label.",
    inputSchema: {
      type: "object",
      properties: { pattern: s("regex, e.g. '^Continue$'"), strict: b("fail if there is more than one match"), noWait: b("") },
      required: ["pattern"],
    },
    cmd: (a) => ["clickLabel", { pattern: a.pattern, strict: a.strict, noWait: a.noWait }],
  },
  {
    name: "browser_type",
    description: "Types into a field. Real input (React/Vue/Lexical see it as human typing).",
    inputSchema: {
      type: "object",
      properties: { ref: REF, text: s("text"), clear: b("clear first (default true)"), noWait: b("") },
      required: ["ref", "text"],
    },
    cmd: (a) => ["type", { ref: a.ref, text: a.text, clear: a.clear, noWait: a.noWait }],
  },
  {
    name: "browser_press",
    description: "Presses a key: Enter, Tab, Escape, Arrow*, Space, Home, End, PageUp/Down, or a single character.",
    inputSchema: { type: "object", properties: { key: s("key"), noWait: b("") }, required: ["key"] },
    cmd: (a) => ["press", { key: a.key, noWait: a.noWait }],
  },
  {
    name: "browser_hover",
    description: "Hovers the mouse over an element (reveals a menu/tooltip that only shows on hover).",
    inputSchema: { type: "object", properties: { ref: REF }, required: ["ref"] },
    cmd: (a) => ["hover", { ref: a.ref }],
  },
  {
    name: "browser_see",
    description: "Screenshot of the viewport (or of one element), already resized, for you to LOOK at the page.",
    inputSchema: { type: "object", properties: { ref: s("optional: crop to this element"), maxPx: n("longest side, default 512") } },
    cmd: (a) => ["see", { ref: a.ref, maxPx: a.maxPx }],
    image: true,
  },
  {
    name: "browser_wait_label",
    description: "Waits for an element with this label to appear. Use it instead of sleep after an action that changes screens.",
    inputSchema: { type: "object", properties: { pattern: s("label regex"), timeoutMs: n("default 15000") }, required: ["pattern"] },
    cmd: (a) => ["waitLabel", { pattern: a.pattern, timeoutMs: a.timeoutMs }],
  },
  {
    name: "browser_wait_until",
    description: "Polls a JS expression until it becomes truthy. Tolerates navigation in between.",
    inputSchema: { type: "object", properties: { expression: s("JS expression"), timeoutMs: n("default 15000") }, required: ["expression"] },
    cmd: (a) => ["waitUntil", { expression: a.expression, timeoutMs: a.timeoutMs }],
  },
  {
    name: "browser_wait_request",
    description:
      "Waits for a network call to finish and returns the HTTP status. Glob pattern ('*/api/submit*') or /regex/. Also catches requests that have just finished.",
    inputSchema: {
      type: "object",
      properties: { pattern: s("glob or /regex/"), method: s("HTTP method filter"), timeoutMs: n("default 30000"), matchRecentMs: n("default 3000") },
      required: ["pattern"],
    },
    cmd: (a) => ["waitRequest", { pattern: a.pattern, method: a.method, timeoutMs: a.timeoutMs, matchRecentMs: a.matchRecentMs }],
  },
  {
    name: "browser_exec",
    description: "Evaluates a JS expression in the page and returns the result as JSON.",
    inputSchema: { type: "object", properties: { expression: s("JS expression") }, required: ["expression"] },
    cmd: (a) => ["exec", { expression: a.expression }],
  },
  {
    name: "browser_history",
    description: "Goes back, forward, or reloads the tab.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["back", "forward", "reload"] } }, required: ["action"] },
    cmd: (a) => [a.action, {}],
  },
  {
    name: "browser_status",
    description: "URL, title and how many requests are in flight right now.",
    inputSchema: { type: "object", properties: {} },
    cmd: () => ["status", {}],
  },
  {
    name: "browser_sessions",
    description: "Lists this folder's sessions (each one is a separate Chrome, with its own profile and tab) and which are up.",
    inputSchema: { type: "object", properties: {} },
    run: () => sessions(),
    global: true,
  },
  {
    name: "browser_close",
    description: "Closes a session's Chrome. The profile (cookies, logins) stays on disk; the next call starts it again.",
    inputSchema: { type: "object", properties: {} },
    run: async (a) => {
      const name = sessionName(a.session);
      conns.get(name)?.close();
      conns.delete(name);
      return (await stopSession(name)) ? `session ${name} closed` : `session ${name} was not running`;
    },
  },
];

const SESSION = s(
  "optional: session name (letters, numbers, _ . -). Each session is a separate Chrome, with its own profile, cookies and tab: use one per parallel task. Omitted = default session"
);
for (const t of TOOLS) if (!t.global) t.inputSchema.properties.session = SESSION;

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// stdin can close with calls still in flight (the daemon takes seconds on a
// wait-request). We only exit when nothing is pending.
let pending = 0;
let stdinClosed = false;
const maybeExit = () => {
  if (stdinClosed && pending === 0) process.exit(0);
};
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => out({ jsonrpc: "2.0", id, error: { code, message } });

async function callTool(id, params) {
  const tool = BY_NAME.get(params?.name);
  if (!tool) return fail(id, -32602, `unknown tool: ${params?.name}`);
  const args = params.arguments ?? {};
  pending++;
  try {
    let result;
    if (tool.run) {
      result = await tool.run(args);
    } else {
      const [cmd, payload] = tool.cmd(args);
      result = await conn(args.session).call(cmd, payload);
    }
    if (tool.image && result?.base64) {
      return reply(id, {
        content: [
          { type: "image", data: result.base64, mimeType: "image/jpeg" },
          { type: "text", text: `${result.width}x${result.height}, ${(result.bytes / 1024).toFixed(1)}KB` },
        ],
      });
    }
    const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    return reply(id, { content: [{ type: "text", text: text ?? "null" }] });
  } catch (e) {
    return reply(id, { content: [{ type: "text", text: `error: ${e?.message ?? e}` }], isError: true });
  } finally {
    pending--;
    maybeExit();
  }
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (id == null) return; // notification: nothing to reply

  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "brow", version: "0.1.0", description: `browser contained in ${STATE_DIR}: one tab per session, sessions isolated from each other` },
      });
    case "tools/list":
      return reply(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call":
      return callTool(id, params);
    case "ping":
      return reply(id, {});
    default:
      return fail(id, -32601, `unsupported method: ${method}`);
  }
});

process.stdin.on("end", () => {
  stdinClosed = true;
  maybeExit();
});
