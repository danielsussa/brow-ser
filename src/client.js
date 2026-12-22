// Client: connects to the folder's daemon or starts one. Auto-spawn with a
// file lock so two simultaneous commands don't start two Chromes.
import { createConnection } from "node:net";
import { closeSync, existsSync, openSync, statSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { LOG_FILE, PKG_ROOT, SOCKET_PATH, STATE_DIR, ensureStateDir, listSessions, sessionPaths } from "./paths.js";

const DAEMON = join(PKG_ROOT, "src", "daemon.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(path, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let done = false;
    // The timer MUST die on success: otherwise it holds the event loop and
    // every CLI command was ~500ms slower than the real response.
    const timer = setTimeout(() => {
      if (done) return;
      sock.destroy();
      finish(null);
    }, timeoutMs);
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const sock = createConnection(path);
    sock.once("connect", () => {
      sock.removeAllListeners("error");
      sock.on("error", () => {});
      finish(sock);
    });
    sock.once("error", () => {
      sock.destroy();
      finish(null);
    });
  });
}

function spawnDaemon(p) {
  ensureStateDir(p.STATE_DIR);
  const fd = openSync(p.LOG_FILE, "a");
  const child = spawn(process.execPath, [DAEMON], {
    detached: true,
    stdio: ["ignore", fd, fd],
    // Explicit BROW_HOME: the daemon runs with its cwd inside .brow/, so if it
    // re-derived the folder from the cwd it would end up creating .brow/.brow.
    // The client decides which folder it is, exactly once, the session's included.
    env: { ...process.env, BROW_HOME: p.STATE_DIR, BROW_SESSION: "" },
    cwd: p.STATE_DIR,
  });
  child.unref();
  closeSync(fd);
  // While THIS process lives we still get the child's exit; we use it to
  // fail in 1s instead of waiting the whole timeout when boot breaks.
  const died = { code: null };
  child.once("exit", (code) => {
    died.code = code ?? 1;
  });
  child.once("error", () => {
    died.code = 1;
  });
  return died;
}

/** Raw lock: whoever creates the file starts the daemon; the rest just wait. */
function acquireLock(p) {
  try {
    if (existsSync(p.LOCK_FILE) && Date.now() - statSync(p.LOCK_FILE).mtimeMs > 60_000) unlinkSync(p.LOCK_FILE);
  } catch {}
  try {
    closeSync(openSync(p.LOCK_FILE, "wx"));
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e; // ENOENT/EACCES is a setup bug, not contention: don't swallow it
  }
}
const releaseLock = (p) => {
  try {
    unlinkSync(p.LOCK_FILE);
  } catch {}
};

async function ensureDaemon(p, { timeoutMs = 45_000 } = {}) {
  ensureStateDir(p.STATE_DIR);
  let sock = await connect(p.SOCKET_PATH, 500);
  if (sock) return sock;

  let died = null;
  const mine = acquireLock(p);
  if (mine) {
    try {
      if (existsSync(p.SOCKET_PATH)) {
        // Stale socket (the daemon died without cleaning up): remove it before starting.
        try {
          unlinkSync(p.SOCKET_PATH);
        } catch {}
      }
      died = spawnDaemon(p);
    } catch (e) {
      releaseLock(p);
      throw e;
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(120);
    sock = await connect(p.SOCKET_PATH, 500);
    if (sock) {
      if (mine) releaseLock(p);
      return sock;
    }
    if (died?.code != null) {
      releaseLock(p);
      throw new Error(`daemon died on boot (code=${died.code}) — see ${p.LOG_FILE}`);
    }
  }
  if (mine) releaseLock(p);
  throw new Error(`daemon did not start in ${timeoutMs / 1000}s — see ${p.LOG_FILE}`);
}

/**
 * Persistent connection: one socket serves N commands (used by the lib and the MCP).
 * `name` picks the session: each one is a separate daemon/Chrome/profile.
 * Omitted = `$BROW_SESSION` or "default" (`.brow/` itself).
 */
export class Session {
  constructor(name) {
    this.paths = sessionPaths(name);
    this.name = this.paths.session;
    this.sock = null;
    this.seq = 0;
    this.pending = new Map();
    this.buf = "";
  }

  async #ensure() {
    if (this.sock && !this.sock.destroyed) return this.sock;
    const sock = await ensureDaemon(this.paths);
    sock.setNoDelay(true);
    sock.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        if (!line.trim()) continue;
        let res;
        try {
          res = JSON.parse(line);
        } catch {
          continue;
        }
        const p = this.pending.get(res.id);
        if (!p) continue;
        this.pending.delete(res.id);
        res.ok ? p.resolve(res.result) : p.reject(new Error(res.error));
      }
    });
    const fail = () => {
      for (const [, p] of this.pending) p.reject(new Error("connection to the daemon dropped"));
      this.pending.clear();
      this.sock = null;
      this.buf = "";
    };
    sock.on("close", fail);
    sock.on("error", fail);
    this.sock = sock;
    return sock;
  }

  async call(cmd, params = {}) {
    const sock = await this.#ensure();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      sock.write(JSON.stringify({ id, cmd, ...params }) + "\n");
    });
  }

  close() {
    if (this.sock) this.sock.destroy();
    this.sock = null;
  }
}

/** Checks whether the session's daemon is up WITHOUT starting one. */
export async function probe(name) {
  const sock = await connect(sessionPaths(name).SOCKET_PATH, 400);
  if (!sock) return false;
  sock.destroy();
  return true;
}

/**
 * Stops the session's daemon and only returns once the socket is really gone.
 * Otherwise the next command reconnects to a dying daemon.
 * Returns false if it was not running.
 */
export async function stopSession(name, { timeoutMs = 10_000 } = {}) {
  if (!(await probe(name))) return false;
  const s = new Session(name);
  await s.call("shutdown").catch(() => {});
  s.close();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probe(name))) return true;
    await sleep(100);
  }
  throw new Error(`session ${s.name}: daemon did not shut down in time`);
}

/** This folder's sessions on disk, with which are up right now. */
export async function sessions() {
  return Promise.all(
    listSessions().map(async (name) => ({ name, running: await probe(name), dir: sessionPaths(name).STATE_DIR }))
  );
}

// Lazy: an invalid $BROW_SESSION becomes an error on the call, not on import.
let shared = null;
/** One-off call against the default session's daemon (starts it if needed). */
export const call = (cmd, params) => (shared ??= new Session()).call(cmd, params);
export const closeShared = () => shared?.close();
export { SOCKET_PATH, LOG_FILE, STATE_DIR };
