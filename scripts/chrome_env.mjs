import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();

// The profile is a live signed-in browser session. Keep it out of version
// control (see .gitignore) and let AISTUDIO_PROFILE relocate it, because the
// skill folder may be read-only once installed.
export const DEFAULT_PROFILE =
  process.env.AISTUDIO_PROFILE || path.resolve(HERE, "..", "chrome-profile");

const CHROME_CANDIDATES = {
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
      : null,
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    path.join(HOME, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ],
};

export function findChrome() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  return (CHROME_CANDIDATES[process.platform] || []).find((p) => p && fs.existsSync(p)) || null;
}

export function chromeNotFoundMessage() {
  const searched = (CHROME_CANDIDATES[process.platform] || []).filter(Boolean);
  return (
    `Google Chrome not found on ${process.platform}. Searched: ${searched.join(" | ") || "(no known paths)"}. ` +
    `Set CHROME_PATH to the full path of the Chrome/Chromium executable.`
  );
}

function defaultUserDataDir() {
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data")
      : null;
  }
  if (process.platform === "darwin") {
    return path.join(HOME, "Library", "Application Support", "Google", "Chrome");
  }
  return path.join(HOME, ".config", "google-chrome");
}

export function readDevToolsActivePort() {
  const userData = defaultUserDataDir();
  if (!userData) return null;
  const activePortFile = path.join(userData, "DevToolsActivePort");
  if (!fs.existsSync(activePortFile)) return null;
  const lines = fs
    .readFileSync(activePortFile, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const port = Number(lines[0]);
  const wsPath = lines[1];
  if (!Number.isInteger(port) || port <= 0 || !wsPath.startsWith("/")) return null;
  return `ws://127.0.0.1:${port}${wsPath}`;
}

export function launchChrome(chromePath, port, profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const child = spawn(
    chromePath,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { detached: true, stdio: "ignore" },
  );
  child.on("error", (err) => {
    console.error(`Chrome failed to start (${chromePath}): ${err.message}`);
  });
  child.unref();
}

function extractAttempts(zipPath, destDir) {
  const psQuote = (s) => `'${s.replace(/'/g, "''")}'`;
  const tar = ["tar", ["-xf", zipPath, "-C", destDir]];
  if (process.platform === "win32") {
    return [
      [
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(destDir)} -Force`,
        ],
      ],
      tar,
    ];
  }
  if (process.platform === "darwin") {
    return [["ditto", ["-x", "-k", zipPath, destDir]], ["unzip", ["-q", "-o", zipPath, "-d", destDir]], tar];
  }
  return [["unzip", ["-q", "-o", zipPath, "-d", destDir]], tar];
}

export function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const attempts = extractAttempts(zipPath, destDir);
  const failures = [];
  for (const [bin, args] of attempts) {
    const res = spawnSync(bin, args, { encoding: "utf8" });
    // res.error means the extractor binary itself is missing (e.g. no unzip on a slim Linux image).
    if (res.error) {
      failures.push(`${bin}: ${res.error.message}`);
      continue;
    }
    if (res.status === 0) return;
    failures.push(`${bin}: ${(res.stderr || res.stdout || "").trim().slice(0, 300)}`);
  }
  throw new Error(`Failed to extract ${path.basename(zipPath)}\n  ${failures.join("\n  ")}`);
}
