// CLI. Output meant to fit in a prompt: dense, no decoration, no color.
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Session, probe, sessions, stopSession, STATE_DIR } from "./client.js";

const HELP = `brow — single-tab, folder-contained browser for agents

State (profile, socket, downloads, screenshots): ${STATE_DIR}

  brow start [--headed]        Start this folder's daemon + Chrome
  brow stop [--all]            Close Chrome and the daemon (--all: every session)
  brow sessions                List the folder's sessions and which are up
  brow info                    pid, uptime, idle time, where the state lives
  brow log [-n 50]             Last lines of the daemon log

  brow nav <url> [--no-wait]   Navigate (accepts "example.com")
  brow url | brow title | brow status
  brow back | forward | reload

  brow snap [--json]           Interactive elements + visible text
  brow find <regex>            Only list what matches the label (no click)

  brow click <ref> [--no-wait]
  brow click-label <regex> [--strict] [--no-wait]
  brow hover <ref>
  brow type <ref> <text> [--keep] [--no-wait]      --keep = don't clear first
  brow paste <ref> <text>      Synthetic ClipboardEvent (Lexical/ProseMirror)
  brow press <key>             Enter Tab Escape Arrow* Space Home End ... or 1 char

  brow wait [ms]               No ms: wait for the page to settle (settled)
  brow wait-label <regex> [--timeout 15000]
  brow wait-until '<js>' [--timeout 15000]
  brow wait-request <glob|/re/> [--method POST] [--timeout 30000] [--match-recent 3000]

  brow see [--ref X] [--max 512] [--quality 80] [--inline] [--out P]
  brow shot [--out P] [--full]
  brow upload <css> <file...>      Local files into an <input type=file>
  brow exec '<js>'

ref = the "id" (sequential, valid only until the next snapshot) or the "sid"
(stable hash of role+label+ancestors, survives re-renders) printed by snap.

--no-wait skips the implicit settled after the action. Use it when a
wait-label/wait-request comes right after.

--session <name> works on any command: each session is a separate Chrome
(profile, cookies, tab), in .brow/sessions/<name>/. Without it, the default session.

Env: BROW_HOME (where the state lives) · BROW_SESSION (default session)
     BROW_HEADED=1 · BROW_CHROME (binary)
     BROW_IDLE=seconds (auto-shutdown when idle; 0 disables; default 1800)
     BROW_WIDTH/BROW_HEIGHT · BROW_NO_SANDBOX=1 · BROW_CHROME_ARGS
`;

// --- parsing ---------------------------------------------------------------
function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const key = a.slice(2);
    const eq = key.indexOf("=");
    if (eq >= 0) {
      flags[key.slice(0, eq)] = key.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { flags, pos };
}

const num = (v, d) => (v == null || v === true ? d : Number(v));
const has = (f, ...names) => names.some((n) => f[n] === true || f[n] === "true");

function die(msg, code = 1) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}

// --- render ----------------------------------------------------------------
function renderSnapshot(s) {
  const out = [`URL   ${s.url}`, `TITLE ${s.title}`, "", `ELEMENTS (${s.elements.length})`];
  if (!s.elements.length) out.push("  (none)");
  for (const e of s.elements) {
    const bits = [`${String(e.id).padStart(3)} ${e.sid}`, `${e.role}`];
    if (e.type) bits.push(`[${e.type}]`);
    bits.push(JSON.stringify(e.label));
    if (e.value) bits.push(`= ${JSON.stringify(e.value)}`);
    if (e.checked != null) bits.push(e.checked ? "✓" : "✗");
    if (e.disabled) bits.push("(disabled)");
    if (e.href) bits.push(`-> ${e.href}`);
    out.push("  " + bits.join(" "));
    if (e.options) {
      out.push("      options: " + e.options.map((o) => o.label).slice(0, 12).join(" | "));
    }
  }
  out.push("", "TEXT", s.text || "(empty)");
  return out.join("\n");
}

function show(v) {
  if (v == null) return;
  if (typeof v === "string") process.stdout.write(v.endsWith("\n") ? v : v + "\n");
  else process.stdout.write(JSON.stringify(v, null, 2) + "\n");
}

// --- commands --------------------------------------------------------------
async function run(cmd, pos, flags, conn) {
  const call = (c, p) => conn.call(c, p);
  const { LOG_FILE, SHOTS_DIR } = conn.paths;
  const noWait = has(flags, "no-wait");
  const asJson = has(flags, "json");

  switch (cmd) {
    case "start": {
      if (has(flags, "headed")) process.env.BROW_HEADED = "1";
      const info = await call("info");
      if (has(flags, "headed") && info.headless) {
        process.stderr.write("warning: a headless daemon was already running in this folder. Run `brow stop` first to switch modes.\n");
      }
      return show(info);
    }
    case "stop": {
      if (has(flags, "all")) {
        const up = (await sessions()).filter((x) => x.running);
        for (const x of up) await stopSession(x.name);
        return show(up.length ? `stopped: ${up.map((x) => x.name).join(", ")}` : "nothing running");
      }
      if (!(await probe(conn.name))) return show("was not running");
      await call("shutdown").catch(() => {});
      return show("stopped");
    }
    case "sessions": {
      const all = await sessions();
      return show(all.map((x) => `${x.running ? "up  " : "down"}  ${x.name.padEnd(16)} ${x.dir}`).join("\n"));
    }
    case "info":
      return show(await call("info"));
    case "log": {
      if (!existsSync(LOG_FILE)) return show("(no log yet)");
      const n = num(flags.n ?? flags.lines, 50);
      return show(readFileSync(LOG_FILE, "utf8").trimEnd().split("\n").slice(-n).join("\n"));
    }

    case "nav":
    case "navigate": {
      if (!pos[0]) die("usage: brow nav <url>");
      return show(await call("navigate", { url: pos[0], noWait }));
    }
    case "url":
      return show(await call("url"));
    case "title":
      return show(await call("title"));
    case "status":
      return show(await call("status"));
    case "back":
    case "forward":
    case "reload":
      return show(await call(cmd, { noWait }));

    case "snap":
    case "snapshot": {
      const s = await call("snapshot");
      return show(asJson ? s : renderSnapshot(s));
    }
    case "find": {
      if (!pos[0]) die("usage: brow find <regex>");
      return show(await call("findLabel", { pattern: pos[0] }));
    }

    case "click": {
      if (!pos[0]) die("usage: brow click <ref>");
      return show(await call("click", { ref: pos[0], noWait }));
    }
    case "click-label": {
      if (!pos[0]) die("usage: brow click-label <regex>");
      return show(await call("clickLabel", { pattern: pos[0], strict: has(flags, "strict"), noWait }));
    }
    case "hover": {
      if (!pos[0]) die("usage: brow hover <ref>");
      return show(await call("hover", { ref: pos[0] }));
    }
    case "type": {
      if (pos.length < 2) die("usage: brow type <ref> <text>");
      return show(await call("type", { ref: pos[0], text: pos.slice(1).join(" "), clear: !has(flags, "keep"), noWait }));
    }
    case "paste": {
      if (pos.length < 2) die("usage: brow paste <ref> <text>");
      return show(await call("paste", { ref: pos[0], text: pos.slice(1).join(" "), noWait }));
    }
    case "press": {
      if (!pos[0]) die("usage: brow press <key>");
      return show(await call("press", { key: pos[0], noWait }));
    }

    case "wait": {
      const ms = pos[0] != null ? Number(pos[0]) : null;
      return show(await call("wait", ms != null ? { ms } : {}));
    }
    case "wait-until": {
      if (!pos[0]) die("usage: brow wait-until '<js>'");
      return show(await call("waitUntil", { expression: pos[0], timeoutMs: num(flags.timeout, 15000) }));
    }
    case "wait-label": {
      if (!pos[0]) die("usage: brow wait-label <regex>");
      return show(await call("waitLabel", { pattern: pos[0], timeoutMs: num(flags.timeout, 15000) }));
    }
    case "wait-request": {
      if (!pos[0]) die("usage: brow wait-request <glob|/regex/>");
      return show(
        await call("waitRequest", {
          pattern: pos[0],
          method: typeof flags.method === "string" ? flags.method : undefined,
          timeoutMs: num(flags.timeout, 30000),
          matchRecentMs: num(flags["match-recent"], 3000),
        })
      );
    }

    case "see": {
      const r = await call("see", {
        ref: typeof flags.ref === "string" ? flags.ref : pos[0],
        maxPx: num(flags.max, 512),
        quality: num(flags.quality, 80),
      });
      if (has(flags, "inline")) return show(`data:image/jpeg;base64,${r.base64}`);
      const out = typeof flags.out === "string" ? flags.out : join(SHOTS_DIR, `see-${Date.now()}.jpg`);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, Buffer.from(r.base64, "base64"));
      return show(`${out}  ${r.width}x${r.height}  ${(r.bytes / 1024).toFixed(1)}KB`);
    }
    case "shot": {
      const r = await call("screenshot", {
        path: typeof flags.out === "string" ? flags.out : undefined,
        fullPage: has(flags, "full"),
      });
      return show(`${r.path}  ${(r.bytes / 1024).toFixed(1)}KB`);
    }
    case "upload": {
      if (!pos[0] || !pos[1]) die("usage: brow upload <input css> <file...>");
      return show(await call("upload", { selector: pos[0], files: pos.slice(1).map((f) => resolve(f)) }));
    }
    case "exec": {
      if (!pos[0]) die("usage: brow exec '<js>'");
      return show(await call("exec", { expression: pos[0] }));
    }

    default:
      die(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { flags, pos } = parse(argv);
  const cmd = pos.shift();
  if (!cmd || cmd === "help" || has(flags, "help") || flags.h) {
    process.stdout.write(HELP);
    return;
  }
  let conn = null;
  try {
    conn = new Session(typeof flags.session === "string" ? flags.session : undefined);
    await run(cmd, pos, flags, conn);
    conn.close();
  } catch (e) {
    conn?.close();
    die(e?.message ?? String(e));
  }
}
