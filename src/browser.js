// The tab. ONE. The whole protocol surface lives here.
//
// The rules that define this browser:
//  - A single tab. Popup/target=_blank become navigation in the same tab (JS
//    guard) and whatever escapes is closed by the Target.targetCreated watchdog.
//  - REAL input (Input.dispatchMouseEvent/KeyEvent) as the primary path, with a
//    fallback to JS dispatch when the hit-test fails (overlay, element outside
//    the viewport). This is what makes clicking a JSF/SPA card work without
//    knowing the framework.
//  - No global state: profile, downloads and screenshots inside .brow/.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Cdp } from "./cdp.js";
import { launchChrome } from "./chrome.js";
import { DOWNLOADS_DIR, SHOTS_DIR } from "./paths.js";
import {
  BOOTSTRAP,
  SNAPSHOT,
  TRACKER_WORLD,
  boxJs,
  clickJs,
  findByLabelJs,
  focusJs,
  hoverJs,
  pasteJs,
  probeJs,
  readValueJs,
  setValueJs,
} from "./scripts.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

// Tunable by env: the default serves the common case, and an odd page can be
// adjusted without touching code.
const SETTLE_TIMEOUT = Number(process.env.BROW_SETTLE_TIMEOUT ?? 8000);
const QUIET_MS = Number(process.env.BROW_QUIET_MS ?? 250);
const DOM_GRACE_MS = Number(process.env.BROW_DOM_GRACE_MS ?? 600);
// After the last fetch/XHR, the render usually comes in a short setTimeout.
// Since we can't instrument the page's timers (it would be detectable), the
// network only counts as quiet after this echo.
const NET_ECHO_MS = Number(process.env.BROW_NET_ECHO_MS ?? 500);
const LOAD_TIMEOUT = Number(process.env.BROW_LOAD_TIMEOUT ?? 15000);

const TRACKER_READ = "window.__brow ? window.__brow.lastMutation : null";
const isApi = (r) => r.type === "XHR" || r.type === "Fetch";

const DESTROYED = /Execution context was destroyed|Cannot find context|Inspected target navigated|Session with given id not found/i;

/** glob (e.g. `*` + `/api/`) or /regex/flags → RegExp */
export function toRegExp(pattern) {
  const m = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
  if (m) return new RegExp(m[1], m[2]);
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(escaped);
}

export class Browser {
  constructor(cdp, child, opts) {
    this.cdp = cdp;
    this.child = child;
    this.opts = opts;
    this.sessionId = null;
    this.targetId = null;
    this.startedAt = Date.now();
    /** ring buffer of finished requests */
    this.finished = [];
    this.inflight = new Map();
    this.netWaiters = new Set();
    /** end of the last fetch/XHR (base of the network echo in settled) */
    this.lastApiEnd = 0;
    /** executionContextId of the isolated world in the main frame (cache) */
    this.trackerCtx = null;
    /** commit of the current document: a request from before it belongs to the previous doc */
    this.docStart = 0;
  }

  static async launch(opts = {}) {
    const { child } = await launchChrome(opts);
    const cdp = new Cdp(child);
    const b = new Browser(cdp, child, opts);
    await b.#attach();
    return b;
  }

  get alive() {
    return !this.cdp.closed && this.child.exitCode === null;
  }

  // --- setup ---------------------------------------------------------------

  async #attach() {
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    const page = targetInfos.find((t) => t.type === "page");
    if (!page) throw new Error("chrome started with no tab");
    this.targetId = page.targetId;
    const { sessionId } = await this.cdp.send("Target.attachToTarget", {
      targetId: page.targetId,
      flatten: true,
    });
    this.sessionId = sessionId;

    await this.send("Page.enable");
    await this.send("Network.enable", { maxTotalBufferSize: 1_000_000, maxResourceBufferSize: 500_000 });
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: BOOTSTRAP, worldName: TRACKER_WORLD });
    await this.#evalTracker(BOOTSTRAP).catch(() => {});

    await this.cdp
      .send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DOWNLOADS_DIR })
      .catch(() => {});

    this.cdp.on((method, params, sid) => this.#onEvent(method, params, sid));
    await this.cdp.send("Target.setDiscoverTargets", { discover: true });
  }

  #onEvent(method, params, sid) {
    if (method === "Target.targetCreated") this.#guardSingleTab(params.targetInfo);
    if (sid !== this.sessionId) return;
    // the "leave page?" dialog blocks the tab (and every following command) until someone answers: nav is already the answer
    if (method === "Page.javascriptDialogOpening" && params.type === "beforeunload") {
      this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      return;
    }
    if (method === "Page.frameNavigated" && !params.frame.parentId) {
      this.trackerCtx = null;
      this.docStart = Date.now();
      return;
    }
    if (method === "Network.requestWillBeSent") {
      this.inflight.set(params.requestId, {
        url: params.request.url,
        method: params.request.method,
        type: params.type,
        start: Date.now(),
        status: null,
      });
    } else if (method === "Network.responseReceived") {
      const r = this.inflight.get(params.requestId);
      if (r) r.status = params.response.status;
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      const r = this.inflight.get(params.requestId);
      if (!r) return;
      this.inflight.delete(params.requestId);
      if (isApi(r)) this.lastApiEnd = Date.now();
      const rec = {
        url: r.url,
        method: r.method,
        status: r.status,
        durationMs: Date.now() - r.start,
        end: Date.now(),
        failed: method === "Network.loadingFailed" ? params.errorText || true : undefined,
      };
      this.finished.push(rec);
      if (this.finished.length > 200) this.finished.shift();
      for (const w of [...this.netWaiters]) w(rec);
    }
  }

  /** A new tab is unaddressable state: adopt its URL and close the target. */
  async #guardSingleTab(info) {
    if (!info || info.type !== "page" || info.targetId === this.targetId) return;
    try {
      let url = info.url;
      for (let i = 0; i < 20 && (!url || url === "about:blank"); i++) {
        await sleep(100);
        const r = await this.cdp.send("Target.getTargetInfo", { targetId: info.targetId }).catch(() => null);
        if (!r) break;
        url = r.targetInfo.url;
      }
      await this.cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
      if (url && url !== "about:blank") await this.navigate(url, { noWait: true });
    } catch {
      /* the watchdog never takes the daemon down */
    }
  }

  send(method, params) {
    return this.cdp.send(method, params, this.sessionId);
  }

  /** How many tabs Chrome really has. It must always be 1: that is the invariant. */
  async pageTargets() {
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    return targetInfos.filter((t) => t.type === "page").map((t) => t.url);
  }

  // --- eval ----------------------------------------------------------------

  /** Runtime.evaluate with exception unwrapping and tolerance to navigation in between. */
  async eval(expression, { awaitPromise = true, retries = 1 } = {}) {
    try {
      const r = await this.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
      });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error(d.exception?.description || d.text || "js exception");
      }
      return r.result?.value;
    } catch (e) {
      if (retries > 0 && DESTROYED.test(String(e.message))) {
        await sleep(150);
        return this.eval(expression, { awaitPromise, retries: retries - 1 });
      }
      throw e;
    }
  }

  /**
   * Runtime.evaluate in the tracker's isolated world. The context comes from
   * Page.createIsolatedWorld with the same worldName as
   * addScriptToEvaluateOnNewDocument. Chrome reuses the world by name, so the
   * `window.__brow` there is the one BOOTSTRAP installed. No Runtime.enable.
   */
  async #evalTracker(expression) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!this.trackerCtx) {
          const { frameTree } = await this.send("Page.getFrameTree");
          const { executionContextId } = await this.send("Page.createIsolatedWorld", {
            frameId: frameTree.frame.id,
            worldName: TRACKER_WORLD,
          });
          this.trackerCtx = executionContextId;
        }
        const r = await this.send("Runtime.evaluate", {
          expression,
          contextId: this.trackerCtx,
          returnByValue: true,
        });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "js exception");
        return r.result?.value;
      } catch (e) {
        this.trackerCtx = null;
        if (attempt > 0 || !DESTROYED.test(String(e.message))) throw e;
        await sleep(150);
      }
    }
  }

  /** in-flight fetch/XHR (what the site waits for before rendering) */
  apiInFlight() {
    let n = 0;
    for (const r of this.inflight.values()) if (isApi(r) && r.start >= this.docStart) n++;
    return n;
  }

  /** Hands local files to an <input type=file> (the first that matches `selector`), like the system file picker. */
  async upload(selector, files) {
    const r = await this.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(selector)})`,
    });
    const objectId = r.result?.objectId;
    if (!objectId) throw new Error(`no element matches ${selector}`);
    await this.send("DOM.setFileInputFiles", { files, objectId });
    return { ok: true, files: files.length };
  }

  // --- "page ready" contract ----------------------------------------------

  /**
   * Settled = fonts loaded + zero in-flight fetch/XHR for `quietMs` (and
   * `NET_ECHO_MS` since the last one finished, for the render that comes in a
   * short timer) + zero DOM mutation for `quietMs`. A declared heuristic: it
   * returns the reason it stopped instead of faking certainty.
   */
  async settled({ timeout = SETTLE_TIMEOUT, quietMs = QUIET_MS, domGraceMs = DOM_GRACE_MS } = {}) {
    const start = Date.now();
    await this.eval(
      `new Promise((res)=>{if(!document.fonts||!document.fonts.ready)return res();const t=setTimeout(res,3000);document.fonts.ready.then(()=>{clearTimeout(t);res();});})`
    ).catch(() => {});

    let quietSince = null;
    let reason = "timeout";
    while (Date.now() - start < timeout) {
      let lastMut = await this.#evalTracker(TRACKER_READ).catch(() => null);
      if (lastMut == null) {
        // document born before the attach (or world recreated): install now
        await this.#evalTracker(BOOTSTRAP).catch(() => {});
        lastMut = await this.#evalTracker(TRACKER_READ).catch(() => null);
      }
      if (lastMut == null) {
        reason = "no-tracker";
        break;
      }
      const now = Date.now();
      const busy = this.apiInFlight() > 0 || now - this.lastApiEnd < NET_ECHO_MS;
      quietSince = busy ? null : (quietSince ?? now);
      const netQuiet = quietSince !== null && now - quietSince >= quietMs;
      const domQuiet = now - lastMut >= quietMs;
      if (netQuiet && domQuiet) {
        reason = "quiet";
        break;
      }
      // A page with a ticker/animation never lets the DOM go quiet. Without
      // this ceiling, every action would pay the whole timeout. With the network
      // quiet we already waited what we could: return with the reason up front
      // instead of hanging for 8s.
      if (netQuiet && now - quietSince >= quietMs + domGraceMs) {
        reason = "dom-busy";
        break;
      }
      await sleep(60);
    }
    return { reason, waitedMs: Date.now() - start };
  }

  async #afterAction(noWait) {
    if (noWait) return undefined;
    return this.settled();
  }

  // --- navigation ----------------------------------------------------------

  /**
   * We wait for DOMContentLoaded, not the `load` event: on an ad-heavy site
   * `load` hangs for tens of seconds without the page being any less ready.
   * What really says "you can act" is the settled right after.
   */
  async navigate(url, { noWait = false, timeout = LOAD_TIMEOUT } = {}) {
    const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
    const ready = noWait
      ? null
      : this.cdp
          .once("Page.domContentEventFired", { sessionId: this.sessionId, timeout })
          .then(() => "dom")
          .catch(() => "load-timeout");
    const r = await this.send("Page.navigate", { url: target });
    if (r.errorText && r.errorText !== "net::ERR_ABORTED") {
      throw new Error(`navigate failed: ${r.errorText} (${target})`);
    }
    const loaded = ready ? await ready : "skipped";
    const settled = await this.#afterAction(noWait);
    return { url: await this.url(), title: await this.title(), loaded, settled };
  }

  async back({ noWait = false } = {}) {
    return this.#history(-1, noWait);
  }
  async forward({ noWait = false } = {}) {
    return this.#history(1, noWait);
  }
  async #history(delta, noWait) {
    const { currentIndex, entries } = await this.send("Page.getNavigationHistory");
    const target = entries[currentIndex + delta];
    if (!target) return { ok: false, error: delta < 0 ? "no history back" : "no history forward" };
    await this.send("Page.navigateToHistoryEntry", { entryId: target.id });
    const settled = await this.#afterAction(noWait);
    return { ok: true, url: await this.url(), settled };
  }
  async reload({ noWait = false } = {}) {
    await this.send("Page.reload");
    const settled = await this.#afterAction(noWait);
    return { ok: true, settled };
  }

  url() {
    return this.eval("location.href").catch(() => "");
  }
  title() {
    return this.eval("document.title").catch(() => "");
  }
  async status() {
    return {
      url: await this.url(),
      title: await this.title(),
      inFlight: this.apiInFlight(),
    };
  }

  // --- snapshot ------------------------------------------------------------

  snapshot() {
    return this.eval(SNAPSHOT, { awaitPromise: false });
  }

  /**
   * Runs the lookup; if the ref does not exist, re-marks the page (snapshot is
   * idempotent and only writes attributes) and tries again. This lets
   * `nav` → `click <sid>` work without an explicit `snap` in between: the sid is
   * deterministic, so it resolves as soon as the marking exists.
   */
  async #lookup(js, ref) {
    const first = await this.eval(js, { awaitPromise: false });
    if (first && first.found !== false && first.ok !== false) return first;
    await this.eval(SNAPSHOT, { awaitPromise: false }).catch(() => {});
    return this.eval(js, { awaitPromise: false });
  }

  // --- actions -------------------------------------------------------------

  /**
   * Click. Primary path = a REAL mouse at the element's center (goes through
   * hit-testing, fires proprietary handlers that only listen for native input).
   * If the point is taken by another element or outside the viewport, it falls
   * back to JS dispatch with wrapper→clickable descendant resolution.
   */
  async click(ref, { noWait = false } = {}) {
    const probe = await this.#lookup(probeJs(ref), ref);
    if (!probe || !probe.found) throw new Error(`ref not found: ${ref}`);
    let via = "real";
    if (probe.inView && probe.hitOk) {
      await this.#mouse(probe.x, probe.y);
    } else {
      const r = await this.eval(clickJs(ref), { awaitPromise: false });
      if (!r?.ok) throw new Error(r?.error ?? "click failed");
      via = "js";
    }
    const settled = await this.#afterAction(noWait);
    return { ok: true, via, label: probe.label, settled };
  }

  async #mouse(x, y) {
    const base = { x, y, button: "left", buttons: 1, clickCount: 1 };
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mouseMoved", buttons: 0 });
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mousePressed" });
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mouseReleased" });
  }

  async hover(ref) {
    const probe = await this.#lookup(probeJs(ref), ref);
    if (!probe || !probe.found) throw new Error(`ref not found: ${ref}`);
    if (probe.inView) {
      await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: probe.x, y: probe.y, buttons: 0 });
      return { ok: true, via: "real", label: probe.label };
    }
    const r = await this.eval(hoverJs(ref), { awaitPromise: false });
    if (!r?.ok) throw new Error(r?.error ?? "hover failed");
    return { ok: true, via: "js", label: probe.label };
  }

  /**
   * Type. Focuses via JS, inserts via Input.insertText (real input: React/Vue/
   * Lexical see it as a person typing). If the value does not match at the end,
   * it falls back to the native setter + input/change.
   */
  async type(ref, text, { clear = true, noWait = false } = {}) {
    const f = await this.#lookup(focusJs(ref, { clear }), ref);
    if (!f?.ok) throw new Error(f?.error ?? `ref not found: ${ref}`);
    let via = "real";
    if (text) await this.send("Input.insertText", { text });
    const got = await this.eval(readValueJs(ref), { awaitPromise: false }).catch(() => null);
    const expected = clear ? text : null;
    if (expected !== null && got !== null && got !== expected) {
      const r = await this.eval(setValueJs(ref, text), { awaitPromise: false });
      if (!r?.ok) throw new Error(r?.error ?? "type failed");
      via = "js";
    }
    const settled = await this.#afterAction(noWait);
    return { ok: true, via, settled };
  }

  async paste(ref, text, { noWait = false } = {}) {
    const r = await this.#lookup(pasteJs(ref, text), ref);
    if (!r?.ok) throw new Error(r?.error ?? "paste failed");
    const settled = await this.#afterAction(noWait);
    return { ...r, settled };
  }

  async press(key, { noWait = false } = {}) {
    const info = KEYS[key] ?? (key.length === 1 ? { key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), text: key } : null);
    if (!info) throw new Error(`unknown key: ${key} (use ${Object.keys(KEYS).join(", ")} or a single character)`);
    const common = { key: info.key, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode };
    await this.send("Input.dispatchKeyEvent", { type: info.text ? "keyDown" : "rawKeyDown", text: info.text, ...common });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
    const settled = await this.#afterAction(noWait);
    return { ok: true, settled };
  }

  // --- intent-based actions ------------------------------------------------

  #labelRe(pattern) {
    const m = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
    return m ? { source: m[1], flags: m[2] || "i" } : { source: pattern, flags: "i" };
  }

  async findLabel(pattern) {
    const { source, flags } = this.#labelRe(pattern);
    return (await this.eval(findByLabelJs(source, flags), { awaitPromise: false })) ?? [];
  }

  async clickLabel(pattern, { strict = false, noWait = false } = {}) {
    const hits = await this.findLabel(pattern);
    if (!hits.length) throw new Error(`no element with a label matching /${pattern}/`);
    if (strict && hits.length > 1) {
      throw new Error(`ambiguous (${hits.length}): ${hits.map((h) => JSON.stringify(h.label)).join(", ")}`);
    }
    const res = await this.click(hits[0].ref, { noWait });
    return { ...res, label: hits[0].label, matches: hits.length };
  }

  async waitUntil(expression, { timeout = 15_000, pollMs = 120 } = {}) {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeout) {
      try {
        const v = await this.eval(`(() => { try { return (${expression}); } catch (e) { return null; } })()`, {
          awaitPromise: false,
          retries: 0,
        });
        if (v) return { ok: true, value: v, waitedMs: Date.now() - start };
        last = v;
      } catch (e) {
        if (!DESTROYED.test(String(e.message))) last = e.message;
      }
      await sleep(pollMs);
    }
    throw new Error(`wait-until timed out after ${timeout}ms: ${expression} (last: ${JSON.stringify(last)})`);
  }

  async waitLabel(pattern, { timeout = 15_000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const hits = await this.findLabel(pattern).catch(() => []);
      if (hits.length) return { ok: true, ...hits[0], waitedMs: Date.now() - start };
      await sleep(120);
    }
    throw new Error(`wait-label timed out after ${timeout}ms: /${pattern}/`);
  }

  /**
   * Waits for a network call. `matchRecentMs` covers the classic race: the
   * request fired BEFORE the command got here, so it looks at the recent buffer
   * and the in-flight requests before subscribing to new ones.
   */
  waitRequest(pattern, { method, timeoutMs = 30_000, matchRecentMs = 3_000 } = {}) {
    const re = toRegExp(pattern);
    const ok = (r) => re.test(r.url) && (!method || r.method.toUpperCase() === method.toUpperCase());
    const cutoff = Date.now() - matchRecentMs;

    for (let i = this.finished.length - 1; i >= 0; i--) {
      const r = this.finished[i];
      if (r.end >= cutoff && ok(r)) return Promise.resolve({ ...r, source: "recent" });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.netWaiters.delete(w);
        reject(new Error(`wait-request timed out after ${timeoutMs}ms: ${pattern}${method ? ` [${method}]` : ""}`));
      }, timeoutMs);
      const w = (rec) => {
        if (!ok(rec)) return;
        clearTimeout(timer);
        this.netWaiters.delete(w);
        resolve({ ...rec, source: "live" });
      };
      this.netWaiters.add(w);
    });
  }

  // --- vision --------------------------------------------------------------

  /** Vision-friendly screenshot: a JPEG already resized by Chrome itself. */
  async see({ ref, maxPx = 512, quality = 80 } = {}) {
    let clip;
    if (ref) {
      let box = await this.eval(boxJs(ref), { awaitPromise: false });
      if (!box) {
        await this.eval(SNAPSHOT, { awaitPromise: false }).catch(() => {});
        box = await this.eval(boxJs(ref), { awaitPromise: false });
      }
      if (!box) throw new Error(`ref not found: ${ref}`);
      clip = { x: box.x, y: box.y, width: Math.max(box.width, 1), height: Math.max(box.height, 1) };
    } else {
      const m = await this.send("Page.getLayoutMetrics");
      const vp = m.cssVisualViewport ?? m.visualViewport;
      clip = { x: vp.pageX, y: vp.pageY, width: vp.clientWidth, height: vp.clientHeight };
    }
    const longest = Math.max(clip.width, clip.height);
    clip.scale = longest > maxPx ? maxPx / longest : 1;
    const { data } = await this.send("Page.captureScreenshot", {
      format: "jpeg",
      quality,
      clip,
      captureBeyondViewport: !!ref,
      fromSurface: true,
    });
    return {
      width: Math.round(clip.width * clip.scale),
      height: Math.round(clip.height * clip.scale),
      bytes: Math.round((data.length * 3) / 4),
      base64: data,
    };
  }

  async screenshot({ path, fullPage = false } = {}) {
    const params = { format: "png", fromSurface: true };
    if (fullPage) {
      const m = await this.send("Page.getLayoutMetrics");
      const c = m.cssContentSize ?? m.contentSize;
      params.clip = { x: 0, y: 0, width: c.width, height: c.height, scale: 1 };
      params.captureBeyondViewport = true;
    }
    const { data } = await this.send("Page.captureScreenshot", params);
    mkdirSync(SHOTS_DIR, { recursive: true });
    const out = path ?? join(SHOTS_DIR, `shot-${Date.now()}.png`);
    writeFileSync(out, Buffer.from(data, "base64"));
    return { path: out, bytes: Buffer.byteLength(data, "base64") };
  }

  // --- end -----------------------------------------------------------------

  async close() {
    try {
      await this.cdp.send("Browser.close");
    } catch {
      /* already dead */
    }
    await sleep(50);
    if (this.child.exitCode === null) this.child.kill("SIGKILL");
  }
}
