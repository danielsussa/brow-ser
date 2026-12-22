# brow

A **single-tab** browser, **contained in its folder**, built for agents to drive.

It derives from [handoff](https://github.com/danielsussa/handoff): same thesis of
an AI-friendly layer, but with the operating model inverted. Instead of **one**
global daemon shared by every agent on the machine, here **each folder has its own**.

```bash
./brow nav example.com
./brow snap
./brow click-label "Learn more"
./brow see --inline        # base64 JPEG, paste it into the prompt
```

## The isolation contract

Running `brow` creates `.brow/` **in the directory you ran it from**, and that is
where everything lives. It does not search parent folders and does not inherit a
daemon from a parent repo:

```
.brow/
├── profile/      Chrome's user-data-dir (cookies, localStorage, logins)
├── daemon.sock   unix socket, not a TCP port: nothing outside can reach it
├── daemon.pid
├── daemon.log
├── downloads/
├── shots/
├── home/         Chrome's $HOME: crashpad, cert DB, fontconfig cache
├── tmp/          Chrome's $TMPDIR: scoped dirs, singleton lock
├── run/          Chrome's $XDG_RUNTIME_DIR: dconf
└── crash/        --crash-dumps-dir
```

The consequences, which are the point:

- **Its own process.** The daemon spawns its own Chrome. `brow stop` kills the
  whole tree. No other agent on the machine shares a process, memory or profile.
- **No debug port.** CDP goes over `--remote-debugging-pipe` (fd 3/4). With
  `--remote-debugging-port` any process on the machine could connect; with a
  pipe, the channel exists only between the daemon and its Chrome.
- **Not even `$HOME` leaks.** Command-line flags don't contain everything: by
  default Chrome writes crashpad to `~/.config/google-chrome/Crash Reports`, the
  cert DB to `~/.local/share/pki`, the dconf cache to `~/.cache`, and a scoped
  dir to `/tmp`, all shared with every other Chrome on the machine. Here the
  process starts with `HOME`, `XDG_*` and `TMPDIR` pointing inside `.brow/`, and
  without `DBUS_SESSION_BUS_ADDRESS`, so it never touches the user's session bus.
- **The session belongs to the folder.** A login made in repo A does not show up
  in repo B. Restarting the daemon loses nothing: the profile is on disk, inside
  the folder.
- **Run it in another folder and it is another browser.** That includes a
  subdirectory: it creates its own `.brow/` and starts its own daemon. To point
  two places at the same state, use `$BROW_HOME`.

The only shared resource left is the Chrome **binary** in `/opt/google/chrome`,
which is read-only and opened by everyone. No file outside `.brow/` is created or
modified; you can check with:

```bash
rm -rf .brow && T=$(date +%s) && ./brow nav example.com
find ~/.config ~/.cache ~/.local /tmp -maxdepth 4 -newermt "@$T" 2>/dev/null
```

The daemon shuts itself down after `BROW_IDLE` seconds of inactivity (default
1800). `BROW_IDLE=0` turns that off.

## Sessions

Each daemon still has **a single tab**. To run several things in parallel in the
same folder (two agents, two accounts, two flows), use **named sessions**: each
one is another daemon, another Chrome and another profile, in
`.brow/sessions/<name>/`, with the same layout as the root.

```bash
./brow nav app.com                      # default session = .brow/ itself
./brow --session admin nav app.com/admin
./brow --session customer nav app.com
./brow sessions                         # which exist and which are up
./brow --session admin stop             # or: ./brow stop --all
```

- Without `--session` (or `$BROW_SESSION`), nothing changes: it is the default
  session.
- A login in one session does **not** show up in another; each profile is separate.
- The name accepts letters, numbers and `_ . -`, up to 32 characters.
- `$BROW_SESSION` sets the default session for the process. Use it to pin each
  agent to its own session without passing the flag on every call.

## Install

Zero dependencies. It needs Node ≥ 20 and a Chrome/Chromium on the system
(`google-chrome`, `chromium`, or `$BROW_CHROME` pointing at the binary; a Chromium
from the Playwright cache works as a fallback).

```bash
git clone <this repo> && cd brow-ser
./brow nav example.com     # starts the daemon on the first call
```

To use it from another repo, point at the binary. The `.brow/` is created in the
cwd:

```bash
cd /my/other/repo
/path/to/brow-ser/brow nav example.com   # creates /my/other/repo/.brow/
```

Add `.brow/` to the `.gitignore` of any repo that uses it.

## CLI

```
brow start [--headed]      brow stop [--all]      brow info      brow log [-n 50]
brow sessions              --session <name> on any command

brow nav <url> [--no-wait]         brow url | title | status
brow back | forward | reload

brow snap [--json]                 interactive elements + visible text
brow find <regex>                  lists what matches the label, without clicking

brow click <ref> [--no-wait]
brow click-label <regex> [--strict] [--no-wait]
brow hover <ref>
brow type <ref> <text> [--keep] [--no-wait]
brow paste <ref> <text>            synthetic ClipboardEvent (rich editors)
brow press <key>                   Enter Tab Escape Arrow* Space ... or 1 char

brow wait [ms]                     no ms = wait for the page to settle
brow wait-label <regex> [--timeout 15000]
brow wait-until '<js>' [--timeout 15000]
brow wait-request <glob|/re/> [--method POST] [--timeout] [--match-recent]

brow see [--ref X] [--max 512] [--quality 80] [--inline] [--out P]
brow shot [--out P] [--full]
brow upload <css> <file...>      # local files into an <input type=file> (DOM.setFileInputFiles)
brow exec '<js>'
```

### ref: the `id` and the `sid`

`brow snap` numbers the elements and also gives each one a `sid`: a
deterministic hash of `role | label | ancestor chain | position among siblings`.

```
    0 f3c2775c input "Name"
    3 e40ec193 button [button] "Continue"
   ^^ ^^^^^^^^
   id sid
```

The `id` is valid until the next snapshot. The **`sid` survives re-renders**: the
SPA can destroy and recreate the button and the `sid` stays the same. Keep the
`sid` when you refer to an element across turns.

Every command that takes a `ref` accepts both. And if the ref does not exist on
the page, the browser re-marks the elements on its own before giving up, so `nav`
followed directly by `click <sid>` works, with no `snap` in between.

## Library

```js
import { brow, Brow } from "./src/index.js";

await brow.nav("https://example.com/login");
const { elements } = await brow.snap();
const user = elements.find((e) => /username/i.test(e.label));

await brow.type(user.sid, "daniel");
await brow.clickLabel("^Sign in$", { noWait: true });
await brow.waitRequest("*/api/session", { method: "POST" });   // the exact HTTP status
await brow.waitLabel("My account");

// another session = another Chrome, runs in parallel with the one above
const admin = new Brow("admin");
await admin.nav("https://example.com/admin");
await admin.shutdown();
```

Types are in `src/index.d.ts`. `brow.call(cmd, params)` is the escape hatch to the
raw protocol.

## MCP

A stdio server, 16 tools, no dependencies. In the `.mcp.json` of the repo that
will use it:

```json
{
  "mcpServers": {
    "brow": { "command": "node", "args": ["/path/to/brow-ser/src/mcp.js"] }
  }
}
```

`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_click_label`,
`browser_type`, `browser_press`, `browser_hover`, `browser_see` (returns the image
inline), `browser_wait_label`, `browser_wait_until`, `browser_wait_request`,
`browser_exec`, `browser_history`, `browser_status`, `browser_sessions`,
`browser_close`.

Every browser tool accepts an optional `session`. The server keeps one connection
per session, so an agent can drive `session: "a"` and `session: "b"` in parallel
without one stepping on the other's tab. `browser_close` closes a session's Chrome
(the profile stays on disk). To give each agent its own session by default:

```json
{ "brow": { "command": "node", "args": ["…/src/mcp.js"], "env": { "BROW_SESSION": "agent-1" } } }
```

## How it works

```
  CLI / lib / MCP
        │  JSON per line
        ▼
  .brow/daemon.sock  ──►  daemon.js   (serial queue: one tab, one command at a time)
                              │  NUL-terminated JSON, fd 3/4
                              ▼
                         Chrome (--remote-debugging-pipe)
                              │  Runtime.evaluate / Input.dispatch*
                              ▼
                         the page
```

The primitives that make the layer "AI-friendly" are **injected JS**, not engine
magic (`src/scripts.js`):

- **`__brow`**: a `MutationObserver` installed at the start of every document, in
  an **isolated world** (`worldName`): the site sees nothing of brow and none of
  its globals are touched. The "network" half of the page-ready contract
  (in-flight fetch/XHR) comes from the `Network.*` events in the daemon. A
  `fetch`/XHR/`setTimeout` wrapper in the page's world is detectable: YouTube cuts
  the video at ~40s when it sees a non-native `fetch`.
- **snapshot**: scans the visible interactive elements, marks `data-brow-id` /
  `data-brow-sid`, and returns role/label/value/options plus the visible text.
- **single-tab guard**: `target=_blank` becomes a navigation in the same tab
  (through the DOM, from the isolated world). `window.open` is not overridden:
  the popup is closed by the `Target.targetCreated` watchdog, which adopts its URL
  in the real tab.

### Real input, with a JS fallback

`click`/`type`/`press` use `Input.dispatchMouseEvent` / `dispatchKeyEvent` /
`insertText`: **real** input, which goes through hit-testing and fires proprietary
handlers that only listen for native events.

Before clicking, the browser measures the element and checks `elementFromPoint`.
If the point is covered (a modal, an overlay) or the element is outside the
viewport, it falls back to JS dispatch, resolving visual wrapper → clickable
descendant. The result says which path was used (`via: "real" | "js"`), so you
are never left in the dark.

### The "page ready" contract

`settled` = fonts loaded **+** zero in-flight fetch/XHR **+** no short timer
scheduled in the wake of a request **+** no DOM mutation, all of it sustained for
250ms. Every mutating action waits for this by default (`--no-wait` skips it).

Timer tracking closes the pattern "the fetch finished and the local render comes
in a `setTimeout(400)`": network and DOM are both quiet in that gap, and a naive
settled would return early. Only timers scheduled **while a request is in flight
or right after one finishes** count. The ticker of an idle page does not, so this
costs no latency in the common case.

Every wait returns **why** it stopped, never just "ok":

| `reason` | meaning |
|---|---|
| `quiet` | network and DOM really settled |
| `dom-busy` | the network settled, but the DOM never stops (ticker, animation). It returned after the grace window instead of hanging |
| `timeout` | hit the ceiling: the page never stops (an ad-heavy site) |
| `no-tracker` | no `__brow` in the isolated world (`about:blank`, a document being swapped) |

## What came from handoff, and what changed

Inherited: snapshot with a stable id, the settled tracker, intent-based actions
(`click-label`/`wait-label`/`wait-until`), `wait-request`, `see`, synthetic paste.

Changed:

| handoff | brow |
|---|---|
| global daemon in `~/.me/`, shared socket | one daemon per folder, everything in `<repo>/.brow/` |
| multi-tab with session claims (`eval "$(handoff session)"`) | one tab per session; sessions are separate Chromes, no claim, no `--tab` |
| Playwright + playwright-extra + stealth + sharp | raw CDP over a pipe, **zero dependencies** |
| click/press by JS dispatch | real input, with a JS fallback when the hit-test fails |
| settled blind to renders in `setTimeout` (a documented limitation) | post-request timers are part of the contract |
| settled hangs until the timeout on a page that always mutates | grace window → `dom-busy` |

Left out on purpose: multi-tab, replay log, Live View / human handoff, anti-bot
stealth, site plugins.

## Known limitations

- **`paste` only works for rich editors.** Lexical/ProseMirror/Quill read the
  event's `clipboardData`; a plain `<input>` ignores a synthetic `ClipboardEvent`.
  The result carries `handled: false` when nothing handled it. In that case use
  `type`.
- **No stealth.** It is a real Chrome with a persistent profile, which already
  gets through on many sites, but there is no `playwright-extra`/stealth plugin.
  Cloudflare Turnstile will block it.
- **`--headed` needs a display.** On WSL without X/Wayland, headless only.
- **A site that never stops loading** spends the settle ceiling (8s) on every
  action. On those, use `--no-wait` + `wait-label`/`wait-request`.
- **Cross-origin `iframe`s** are not in the snapshot (the CDP session belongs to
  the main frame).

## Env

| var | default | what |
|---|---|---|
| `BROW_HOME` | `<cwd>/.brow` | where the state lives (everything else derives from it) |
| `BROW_SESSION` | `default` | session used when none is passed |
| `BROW_CHROME` | autodetect | Chrome binary |
| `BROW_HEADED` | `0` | `1` opens a window |
| `BROW_IDLE` | `1800` | seconds until it shuts itself down (`0` = never) |
| `BROW_WIDTH` / `BROW_HEIGHT` | `1280` / `800` | viewport |
| `BROW_SETTLE_TIMEOUT` | `8000` | settle ceiling (ms) |
| `BROW_QUIET_MS` | `250` | required quiet window |
| `BROW_DOM_GRACE_MS` | `600` | grace for a DOM that never stops |
| `BROW_NET_ECHO_MS` | `500` | after the last fetch/XHR, how long the network still counts as busy (a render that comes in a short timer) |
| `BROW_LOAD_TIMEOUT` | `15000` | DOMContentLoaded ceiling on `nav` |
| `BROW_NO_SANDBOX` | — | `1` forces `--no-sandbox` (boot already retries with it if the sandbox fails) |
| `BROW_CHROME_ARGS` | — | extra flags for Chrome |

## Tests

```bash
node test/smoke.mjs
```

It starts its own server and daemon (a temporary `BROW_HOME`, so it does not touch
your session) and covers: boot, **state containment inside the folder**, stable
sid across re-renders, real input, the occluded-click fallback, the single-tab
guard on both paths, late render after a fetch, a page with a ticker,
`wait-request`, `see`, session persistence across restarts, a clean error that
does not take the daemon down, and isolated parallel sessions (separate Chromes
and localStorage).
