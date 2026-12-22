// Finds and starts ONE Chrome, with everything pointing inside the folder:
// profile, cache, downloads, crash dumps. No debug port, only the pipe.
import { spawn } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  CHROME_HOME,
  CHROME_RUN,
  CHROME_TMP,
  CRASH_DIR,
  PROFILE_DIR,
  ensureStateDir,
} from "./paths.js";

const CANDIDATES = [
  process.env.BROW_CHROME,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
].filter(Boolean);

function playwrightCacheChrome() {
  // If Playwright already downloaded a Chromium on this machine, it works as a fallback.
  const base = join(homedir(), ".cache", "ms-playwright");
  try {
    const dirs = readdirSync(base)
      .filter((d) => d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const d of dirs) {
      for (const rel of ["chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
        const p = join(base, d, rel);
        try {
          accessSync(p, constants.X_OK);
          return p;
        } catch {}
      }
    }
  } catch {}
  return null;
}

export function findChrome() {
  for (const p of CANDIDATES) {
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {}
  }
  const pw = playwrightCacheChrome();
  if (pw) return pw;
  throw new Error(
    "chrome not found. Install google-chrome/chromium or point $BROW_CHROME at the binary."
  );
}

function baseArgs({ headless, width, height }) {
  const args = [
    "--remote-debugging-pipe",
    `--user-data-dir=${PROFILE_DIR}`,
    `--window-size=${width},${height}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--no-service-autorun",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-breakpad",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--disable-sync",
    "--disable-hang-monitor",
    "--disable-prompt-on-repost",
    "--disable-popup-blocking",
    "--metrics-recording-only",
    "--password-store=basic",
    "--use-mock-keychain",
    "--hide-crash-restore-bubble",
    // Without this crashpad writes to a shared database in ~/.config/google-chrome.
    "--disable-crash-reporter",
    `--crash-dumps-dir=${CRASH_DIR}`,
    `--disk-cache-dir=${join(PROFILE_DIR, "Cache")}`,
    "--disable-features=Translate,MediaRouter,OptimizationHints,AcceptCHFrame,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,BackForwardCache",
    "--propagate-iph-for-testing",
  ];
  if (headless) args.push("--headless=new");
  if (process.env.BROW_NO_SANDBOX === "1") args.push("--no-sandbox");
  if (process.env.BROW_CHROME_ARGS) args.push(...process.env.BROW_CHROME_ARGS.split(/\s+/).filter(Boolean));
  args.push("about:blank");
  return args;
}

/**
 * Chrome's environment pointing entirely inside `.brow/`. Command-line flags
 * don't cover everything: crashpad, the NSS cert DB, the dconf cache and scoped
 * dirs go through HOME/XDG/TMPDIR. Redirecting the root makes them all land in
 * the folder. DBUS is taken out too: without it Chrome does not touch the
 * user's session bus (and we already use password-store=basic, so it isn't missed).
 */
function containedEnv() {
  const env = { ...process.env };
  delete env.DBUS_SESSION_BUS_ADDRESS;
  delete env.DBUS_SYSTEM_BUS_ADDRESS;
  return {
    ...env,
    HOME: CHROME_HOME,
    XDG_CONFIG_HOME: join(CHROME_HOME, ".config"),
    XDG_CACHE_HOME: join(CHROME_HOME, ".cache"),
    XDG_DATA_HOME: join(CHROME_HOME, ".local", "share"),
    XDG_STATE_HOME: join(CHROME_HOME, ".local", "state"),
    XDG_RUNTIME_DIR: CHROME_RUN,
    TMPDIR: CHROME_TMP,
    TMP: CHROME_TMP,
    TEMP: CHROME_TMP,
  };
}

function spawnChrome(bin, args) {
  const child = spawn(bin, args, {
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    detached: false,
    env: containedEnv(),
  });
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });
  child.stdout.resume();
  return { child, getStderr: () => stderr };
}

/**
 * Starts Chrome. If it dies in the first seconds because of the sandbox (common
 * on WSL/containers without user namespaces), it retries with --no-sandbox.
 */
export async function launchChrome({ headless = true, width = 1280, height = 800 } = {}) {
  ensureStateDir();
  const bin = findChrome();

  const attempt = (extra) =>
    new Promise((resolve, reject) => {
      const args = [...baseArgs({ headless, width, height })];
      if (extra) args.unshift(extra);
      const { child, getStderr } = spawnChrome(bin, args);
      let settled = false;
      const onExit = (code) => {
        if (settled) return;
        settled = true;
        const err = new Error(`chrome died on boot (code=${code})\n${getStderr().trim()}`);
        err.stderr = getStderr();
        reject(err);
      };
      child.once("exit", onExit);
      child.once("error", (e) => {
        if (settled) return;
        settled = true;
        reject(e);
      });
      // No immediate exit = it started. The CDP pipe confirms right after.
      setTimeout(() => {
        if (settled) return;
        settled = true;
        child.off("exit", onExit);
        resolve({ child, bin });
      }, 250);
    });

  try {
    return await attempt(null);
  } catch (e) {
    const s = String(e.stderr ?? e.message);
    if (/sandbox|SUID|namespace|Operation not permitted/i.test(s)) {
      return attempt("--no-sandbox");
    }
    throw e;
  }
}
