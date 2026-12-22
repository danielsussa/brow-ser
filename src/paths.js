// Where ALL of the browser's state lives. The rule is literal: nothing outside
// this folder.
//
// `.brow/` is created in the directory you ran brow from: no searching upward,
// no inheriting the daemon of a parent repo. Run it in another folder and it is
// another browser: another process, another profile, another socket.
// `$BROW_HOME` overrides.
//
// Named sessions live in `.brow/sessions/<name>/`, with the same layout as the
// root: each one is another daemon, another Chrome, another profile. The
// "default" session is `.brow/` itself, so whoever never passes a session sees
// no difference.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function resolveStateDir(cwd = process.cwd()) {
  return process.env.BROW_HOME ? resolve(process.env.BROW_HOME) : join(resolve(cwd), ".brow");
}

export const STATE_DIR = resolveStateDir();
export const SESSIONS_DIR = join(STATE_DIR, "sessions");

/** Layout of a state folder. Applies to the root and to each session. */
export function layout(dir) {
  return {
    STATE_DIR: dir,
    PROFILE_DIR: join(dir, "profile"),
    SOCKET_PATH: join(dir, "daemon.sock"),
    PID_FILE: join(dir, "daemon.pid"),
    LOCK_FILE: join(dir, "daemon.lock"),
    LOG_FILE: join(dir, "daemon.log"),
    SHOTS_DIR: join(dir, "shots"),
    DOWNLOADS_DIR: join(dir, "downloads"),
    // Chrome's environment sandbox: without this it writes crashpad to
    // ~/.config/google-chrome, the cert DB to ~/.local/share/pki, the dconf cache
    // and a scoped dir to /tmp, all shared with every other Chrome on the machine.
    CHROME_HOME: join(dir, "home"),
    CHROME_TMP: join(dir, "tmp"),
    CHROME_RUN: join(dir, "run"),
    CRASH_DIR: join(dir, "crash"),
  };
}

export const {
  PROFILE_DIR,
  SOCKET_PATH,
  PID_FILE,
  LOCK_FILE,
  LOG_FILE,
  SHOTS_DIR,
  DOWNLOADS_DIR,
  CHROME_HOME,
  CHROME_TMP,
  CHROME_RUN,
  CRASH_DIR,
} = layout(STATE_DIR);

// Short on purpose: a unix socket path is capped at ~108 bytes.
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

/** Normalizes the session name. Empty/omitted = `$BROW_SESSION` or "default". */
export function sessionName(name) {
  const n = name == null || name === "" ? process.env.BROW_SESSION || "default" : String(name);
  if (!SESSION_RE.test(n)) {
    throw new Error(`invalid session name: ${JSON.stringify(n)} (letters, numbers, _ . -; up to 32 chars)`);
  }
  return n;
}

/** A session's paths, plus the normalized name. */
export function sessionPaths(name) {
  const session = sessionName(name);
  return { session, ...layout(session === "default" ? STATE_DIR : join(SESSIONS_DIR, session)) };
}

/** Sessions that already exist on disk ("default" always comes first). */
export function listSessions() {
  const names = ["default"];
  if (existsSync(SESSIONS_DIR)) {
    for (const d of readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
      if (d.isDirectory() && SESSION_RE.test(d.name) && d.name !== "default") names.push(d.name);
    }
  }
  return names;
}

/** Creates a state folder's tree. Idempotent. */
export function ensureStateDir(dir = STATE_DIR) {
  const p = layout(dir);
  mkdirSync(dir, { recursive: true });
  for (const d of [p.PROFILE_DIR, p.DOWNLOADS_DIR, p.SHOTS_DIR, p.CHROME_HOME, p.CHROME_TMP, p.CRASH_DIR]) {
    mkdirSync(d, { recursive: true });
  }
  mkdirSync(p.CHROME_RUN, { recursive: true, mode: 0o700 });
  return dir;
}
