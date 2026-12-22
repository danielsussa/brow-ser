// Library API. Same surface as the CLI, so the agent can write a script
// instead of chaining shell calls. Connects to the folder's daemon (starts it
// if needed).
//
//   new Brow()          default session (or $BROW_SESSION)
//   new Brow("login")   another Chrome, another profile, in .brow/sessions/login/
import { Session, probe, sessions, stopSession } from "./client.js";
import { STATE_DIR, SOCKET_PATH, LOG_FILE, PROFILE_DIR, DOWNLOADS_DIR } from "./paths.js";

export class Brow {
  /** @param {Session | string} [session] a ready instance or a session name */
  constructor(session) {
    this.session = session instanceof Session ? session : new Session(session);
  }

  /** The session's normalized name ("default" when omitted). */
  get name() {
    return this.session.name;
  }
  /** Paths of this session's state folder. */
  get paths() {
    return this.session.paths;
  }

  /** Escape hatch: any protocol command, raw. */
  call(cmd, params) {
    return this.session.call(cmd, params);
  }

  info() {
    return this.call("info");
  }
  running() {
    return probe(this.name);
  }

  nav(url, opts = {}) {
    return this.call("navigate", { url, ...opts });
  }
  url() {
    return this.call("url");
  }
  title() {
    return this.call("title");
  }
  status() {
    return this.call("status");
  }
  back(opts = {}) {
    return this.call("back", opts);
  }
  forward(opts = {}) {
    return this.call("forward", opts);
  }
  reload(opts = {}) {
    return this.call("reload", opts);
  }

  snap() {
    return this.call("snapshot");
  }
  find(pattern) {
    return this.call("findLabel", { pattern });
  }
  exec(expression) {
    return this.call("exec", { expression });
  }

  click(ref, opts = {}) {
    return this.call("click", { ref, ...opts });
  }
  clickLabel(pattern, opts = {}) {
    return this.call("clickLabel", { pattern, ...opts });
  }
  hover(ref) {
    return this.call("hover", { ref });
  }
  type(ref, text, opts = {}) {
    return this.call("type", { ref, text, ...opts });
  }
  paste(ref, text, opts = {}) {
    return this.call("paste", { ref, text, ...opts });
  }
  press(key, opts = {}) {
    return this.call("press", { key, ...opts });
  }

  /** No ms: wait for the page to settle. With ms: sleep. */
  wait(ms) {
    return this.call("wait", ms == null ? {} : { ms });
  }
  waitLabel(pattern, opts = {}) {
    return this.call("waitLabel", { pattern, timeoutMs: opts.timeout });
  }
  waitUntil(expression, opts = {}) {
    return this.call("waitUntil", { expression, timeoutMs: opts.timeout });
  }
  waitRequest(pattern, opts = {}) {
    return this.call("waitRequest", {
      pattern,
      method: opts.method,
      timeoutMs: opts.timeout,
      matchRecentMs: opts.matchRecent,
    });
  }

  see(opts = {}) {
    return this.call("see", opts);
  }
  screenshot(opts = {}) {
    return this.call("screenshot", opts);
  }

  /** Closes only the connection: Chrome stays up for the next command. */
  disconnect() {
    this.session.close();
  }
  /**
   * Kills this session's Chrome and daemon, and only returns once the socket
   * is really gone. Otherwise the next command reconnects to a dying daemon
   * and gets "connection dropped" thrown at it.
   */
  async shutdown(opts) {
    this.session.close();
    await stopSession(this.name, opts);
  }
}

/** A ready instance, bound to the current folder's default session. */
export const brow = new Brow();

export { Session, probe, sessions, stopSession };
export const paths = { STATE_DIR, SOCKET_PATH, LOG_FILE, PROFILE_DIR, DOWNLOADS_DIR };
