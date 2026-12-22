export interface SnapshotElement {
  /** Sequential index. Valid only until the next snapshot. */
  id: string;
  /** Deterministic hash of role|label|ancestors|position. Survives re-renders. */
  sid: string;
  tag: string;
  role: string;
  label: string;
  type?: string;
  value?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  options?: { value: string; label: string }[];
}

export interface Snapshot {
  url: string;
  title: string;
  elements: SnapshotElement[];
  /** The body's innerText, cut at 4000 chars. */
  text: string;
}

/** A declared heuristic: why the wait stopped, and how long it waited. */
export interface Settled {
  reason: "quiet" | "dom-busy" | "timeout" | "no-tracker";
  waitedMs: number;
}

export interface ActionResult {
  ok: true;
  /** "real" = Input.dispatchMouseEvent/KeyEvent. "js" = dispatch fallback. */
  via?: "real" | "js";
  label?: string;
  settled?: Settled;
}

export interface NetRecord {
  url: string;
  method: string;
  status: number | null;
  durationMs: number;
  end: number;
  failed?: string | true;
  source: "recent" | "live";
}

export interface SeeResult {
  width: number;
  height: number;
  bytes: number;
  /** Base64 JPEG, ready to paste into a prompt. */
  base64: string;
}

export interface Info {
  tabs: string[] | null;
  pid: number;
  chromePid: number | null;
  headless: boolean;
  stateDir: string;
  socket: string;
  startedAt: number | null;
  uptimeSec: number;
  idleSec: number;
}

export interface LabelHit {
  ref: string;
  label: string;
  tag: string;
}

/** ref = the snapshot's `id` or `sid` (or the ephemeral ref returned by find). */
export type Ref = string;

export interface SessionInfo {
  name: string;
  running: boolean;
  /** The session's state folder: `.brow/` (default) or `.brow/sessions/<name>/`. */
  dir: string;
}

/** Persistent connection to a session's daemon. */
export declare class Session {
  /** Omitted = `$BROW_SESSION` or "default". */
  constructor(name?: string);
  readonly name: string;
  readonly paths: Record<string, string>;
  call(cmd: string, params?: Record<string, unknown>): Promise<any>;
  close(): void;
}

export declare class Brow {
  /** A Session instance or a session name. Each session is a separate Chrome. */
  constructor(session?: Session | string);
  readonly name: string;
  readonly paths: Record<string, string>;
  call(cmd: string, params?: Record<string, unknown>): Promise<unknown>;
  info(): Promise<Info>;
  running(): Promise<boolean>;

  nav(url: string, opts?: { noWait?: boolean }): Promise<{ url: string; title: string; settled?: Settled }>;
  url(): Promise<string>;
  title(): Promise<string>;
  status(): Promise<{ url: string; title: string; inFlight: number | null }>;
  back(opts?: { noWait?: boolean }): Promise<ActionResult>;
  forward(opts?: { noWait?: boolean }): Promise<ActionResult>;
  reload(opts?: { noWait?: boolean }): Promise<ActionResult>;

  snap(): Promise<Snapshot>;
  find(pattern: string): Promise<LabelHit[]>;
  exec<T = unknown>(expression: string): Promise<T>;

  click(ref: Ref, opts?: { noWait?: boolean }): Promise<ActionResult>;
  clickLabel(pattern: string, opts?: { strict?: boolean; noWait?: boolean }): Promise<ActionResult & { matches: number }>;
  hover(ref: Ref): Promise<ActionResult>;
  type(ref: Ref, text: string, opts?: { clear?: boolean; noWait?: boolean }): Promise<ActionResult>;
  paste(ref: Ref, text: string, opts?: { noWait?: boolean }): Promise<ActionResult>;
  press(key: string, opts?: { noWait?: boolean }): Promise<ActionResult>;

  wait(ms?: number): Promise<Settled | { ok: true; ms: number }>;
  waitLabel(pattern: string, opts?: { timeout?: number }): Promise<LabelHit & { ok: true; waitedMs: number }>;
  waitUntil<T = unknown>(expression: string, opts?: { timeout?: number }): Promise<{ ok: true; value: T; waitedMs: number }>;
  waitRequest(pattern: string, opts?: { method?: string; timeout?: number; matchRecent?: number }): Promise<NetRecord>;

  see(opts?: { ref?: Ref; maxPx?: number; quality?: number }): Promise<SeeResult>;
  screenshot(opts?: { path?: string; fullPage?: boolean }): Promise<{ path: string; bytes: number }>;

  disconnect(): void;
  shutdown(opts?: { timeoutMs?: number }): Promise<void>;
}

export declare const brow: Brow;
/** Is the session's daemon up? Does not start one. Omitted = default. */
export declare function probe(session?: string): Promise<boolean>;
/** This folder's sessions on disk ("default" always first). */
export declare function sessions(): Promise<SessionInfo[]>;
/** Stops the session; false if it was not running. */
export declare function stopSession(session?: string, opts?: { timeoutMs?: number }): Promise<boolean>;
export declare const paths: {
  STATE_DIR: string;
  SOCKET_PATH: string;
  LOG_FILE: string;
  PROFILE_DIR: string;
  DOWNLOADS_DIR: string;
};
