// End-to-end smoke: starts a local server and an isolated daemon, and exercises
// the whole path. `node test/smoke.mjs`. Uses its own BROW_HOME so it does not
// touch the folder's working session.
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BROW_HOME = mkdtempSync(join(tmpdir(), "brow-smoke-"));
const { Brow, sessions } = await import("../src/index.js");
const brow = new Brow();

const PAGE = `<!doctype html><meta charset=utf-8><title>smoke</title>
<input id=field placeholder="Name">
<button id=go onclick="log('submit:'+field.value)">Continue</button>
<div id=card onclick="log('card')"><span>Card</span></div>
<div style="position:relative;width:180px">
  <button onclick="log('veiled')">Under the veil</button>
  <div style="position:absolute;inset:0;background:rgba(0,0,0,.05)"></div>
</div>
<a id=blank href="/other" target="_blank">new tab</a>
<button onclick="window.open('/other')">popup</button>
<button onclick="slow()">slow fetch</button>
<ul id=list></ul><pre id=out></pre>
<script>
function log(m){out.textContent += m + "\\n"}
async function slow(){ await fetch('/slow'); setTimeout(()=>{const p=document.createElement('p');p.id='late';p.textContent='late';document.body.appendChild(p)},400) }
function render(){ list.innerHTML=''; ['Save','Delete'].forEach(t=>{const li=document.createElement('li');const b=document.createElement('button');b.textContent=t;li.appendChild(b);list.appendChild(li)}) }
render(); window.render = render;
</script>`;

// A page that touches the DOM forever: without the grace window, every action
// here would wait the whole settle timeout.
const TICKER = `<!doctype html><meta charset=utf-8><title>ticker</title>
<button onclick="n++">bump</button><span id=t></span>
<script>let n=0;(function tick(){t.textContent=n+' '+Date.now();setTimeout(tick,100)})()</script>`;

const T0 = Date.now();

const server = createServer((req, res) => {
  if (req.url.startsWith("/slow")) {
    return setTimeout(() => res.end("{}"), 800);
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (req.url.startsWith("/other")) return res.end("<title>other</title><h1>other</h1>");
  if (req.url.startsWith("/ticker")) return res.end(TICKER);
  res.end(PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

let pass = 0;
let fail = 0;
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    pass++;
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ""} (${Date.now() - t0}ms)`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name} — ${e.message}`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

console.log(`smoke in ${process.env.BROW_HOME}`);

await check("boot + navigate", async () => {
  const r = await brow.nav(BASE);
  assert(r.title === "smoke", `title=${r.title}`);
  return r.settled.reason;
});

await check("nothing is written outside .brow", async () => {
  const home = process.env.BROW_HOME;
  // Did the HOME/XDG/TMPDIR redirect take? These only exist if it did.
  assert(existsSync(join(home, "home", ".config", "google-chrome")), "crashpad did not land inside the folder");
  assert(readdirSync(join(home, "tmp")).some((d) => d.includes("Chrome")), "scoped dir did not land inside the folder");
  // And nothing new from Chrome showed up in the system /tmp or the real HOME.
  const strays = readdirSync(tmpdir())
    .filter((d) => /^\.?(com\.google\.Chrome|org\.chromium)/.test(d))
    .filter((d) => {
      try {
        return statSync(join(tmpdir(), d)).mtimeMs >= T0;
      } catch {
        return false;
      }
    });
  assert(strays.length === 0, `leaked to /tmp: ${strays.join(", ")}`);
  return `home/, tmp/, run/ contained`;
});

await check("snapshot with stable sid", async () => {
  const a = await brow.snap();
  assert(a.elements.length >= 7, `${a.elements.length} elements`);
  await brow.exec("render()");
  const b = await brow.snap();
  const sids = (s) => s.elements.filter((e) => ["Save", "Delete"].includes(e.label)).map((e) => e.sid);
  assert(JSON.stringify(sids(a)) === JSON.stringify(sids(b)), "sid changed after re-render");
  return `${a.elements.length} elems, sids ${sids(a).join(",")}`;
});

await check("real type + click by label", async () => {
  const el = (await brow.snap()).elements.find((e) => e.tag === "input");
  await brow.type(el.sid, "Daniel");
  const r = await brow.clickLabel("^Continue$");
  assert(r.via === "real", `via=${r.via}`);
  const out = await brow.exec("out.textContent");
  assert(out.includes("submit:Daniel"), out);
  return "via real";
});

await check("click on a wrapper resolves the descendant", async () => {
  await brow.clickLabel("^Card$");
  assert((await brow.exec("out.textContent")).includes("card"));
});

await check("occluded click falls back to js", async () => {
  const r = await brow.clickLabel("Under the veil");
  assert(r.via === "js", `expected the js fallback, got ${r.via}`);
  assert((await brow.exec("out.textContent")).includes("veiled"));
  return "via js";
});

// Anti-bot (e.g. YouTube) checks whether fetch/XHR/timers are native. The
// tracker lives in an isolated world: the page's world can't see anything of brow.
await check("page untouched (no __brow, native globals)", async () => {
  await brow.nav(BASE);
  const r = await brow.exec(
    `[typeof window.__brow, ...[fetch, XMLHttpRequest.prototype.send, setTimeout, clearTimeout, window.open].map((f) => /\\[native code\\]/.test(Function.prototype.toString.call(f)))]`
  );
  assert(r[0] === "undefined", "window.__brow visible in the page");
  assert(r.slice(1).every(Boolean), `non-native global: ${JSON.stringify(r)}`);
});

await check("target=_blank navigates in the same tab", async () => {
  await brow.nav(BASE);
  await brow.clickLabel("new tab");
  await brow.waitUntil("location.pathname === '/other'", { timeout: 5000 });
  assert((await brow.info()).tabs.length === 1, "opened more than one tab");
});

await check("window.open navigates in the same tab", async () => {
  await brow.nav(BASE);
  await brow.clickLabel("^popup$");
  await brow.waitUntil("location.pathname === '/other'", { timeout: 5000 });
  assert((await brow.info()).tabs.length === 1, "opened more than one tab");
});

await check("settled waits for the late render after a fetch", async () => {
  await brow.nav(BASE);
  const r = await brow.clickLabel("slow fetch");
  assert(await brow.exec("!!document.getElementById('late')"), "settled returned before the late render");
  return `${r.settled.waitedMs}ms`;
});

await check("a page with a ticker does not pay the whole timeout", async () => {
  await brow.nav(`${BASE}/ticker`);
  const r = await brow.clickLabel("bump");
  assert(r.settled.reason === "dom-busy", `reason=${r.settled.reason}`);
  assert(r.settled.waitedMs < 2000, `${r.settled.waitedMs}ms — DOM grace did not apply`);
  return `${r.settled.waitedMs}ms (${r.settled.reason})`;
});

await check("wait-request catches the request", async () => {
  await brow.nav(BASE);
  brow.clickLabel("slow fetch", { noWait: true }).catch(() => {});
  const r = await brow.waitRequest("*/slow", { timeout: 8000 });
  assert(r.status === 200, `status=${r.status}`);
  return `${r.source} ${r.durationMs}ms`;
});

await check("see returns a small jpeg", async () => {
  const r = await brow.see({ maxPx: 320 });
  assert(r.base64.length > 500 && r.bytes < 60_000, `${r.bytes} bytes`);
  return `${r.width}x${r.height} ${(r.bytes / 1024).toFixed(1)}KB`;
});

await check("session persists across restarts", async () => {
  await brow.exec("localStorage.setItem('k','v')");
  await brow.shutdown();
  await brow.nav(BASE);
  assert((await brow.exec("localStorage.getItem('k')")) === "v", "localStorage is gone");
});

await check("the error is clean and does not take the daemon down", async () => {
  await brow.click("ref-that-does-not-exist").then(
    () => {
      throw new Error("should have failed");
    },
    (e) => assert(/not found/.test(e.message), e.message)
  );
  assert((await brow.title()) === "smoke");
});

await check("parallel sessions are isolated", async () => {
  const other = new Brow("parallel");
  try {
    await Promise.all([other.nav(`${BASE}/other`), brow.exec("localStorage.setItem('who','default')")]);
    // Both Chromes up at the same time, each in its own tab.
    const [a, b] = await Promise.all([brow.info(), other.info()]);
    assert(a.chromePid !== b.chromePid, "same Chrome in both sessions");
    assert(b.stateDir === join(process.env.BROW_HOME, "sessions", "parallel"), `stateDir=${b.stateDir}`);
    assert((await brow.title()) === "smoke" && (await other.title()) === "other", "one session touched the other's tab");
    // Same origin, different profiles: localStorage does not leak.
    assert((await other.exec("localStorage.getItem('who')")) === null, "localStorage leaked between sessions");
    const up = (await sessions()).filter((x) => x.running).map((x) => x.name);
    assert(up.includes("default") && up.includes("parallel"), `running: ${up}`);
  } finally {
    await other.shutdown();
  }
  assert(!(await other.running()), "the parallel session did not shut down");
  assert(await brow.running(), "stopping the parallel session took the default one down");
});

await brow.shutdown();
brow.disconnect();
server.close();
rmSync(process.env.BROW_HOME, { recursive: true, force: true });
console.log(`\n${pass} ok, ${fail} failures`);
process.exit(fail ? 1 : 0);
