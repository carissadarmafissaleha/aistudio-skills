#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_PROFILE,
  chromeNotFoundMessage,
  findChrome,
  launchChrome,
  readDevToolsActivePort,
} from "./chrome_env.mjs";

const TARGET_URL = "https://aistudio.google.com/generate-speech";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = {
    input: "",
    output: "",
    voice: "Enzo",
    model: "Gemini 3.8 Flash TTS",
    style: "",
    port: 9238,
    profile: DEFAULT_PROFILE,
    dedicated: true,
    waitLogin: true,
    loginTimeout: 300,
    selfCheck: false,
    keepOpen: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-check") opts.selfCheck = true;
    else if (a === "--keep-open") opts.keepOpen = true;
    else if (a === "--dedicated") opts.dedicated = true;
    else if (a === "--attach-main") opts.dedicated = false;
    else if (a === "--no-wait-login") opts.waitLogin = false;
    else if (a === "--login-timeout") opts.loginTimeout = Number(argv[++i] || 300);
    else if (a === "--input") opts.input = argv[++i] || "";
    else if (a === "--output") opts.output = argv[++i] || "";
    else if (a === "--voice") opts.voice = argv[++i] || "Enzo";
    else if (a === "--model") opts.model = argv[++i] || "Gemini 3.8 Flash TTS";
    else if (a === "--style") opts.style = argv[++i] || "";
    else if (a === "--port") opts.port = Number(argv[++i] || 9238);
    else if (a === "--profile") opts.profile = argv[++i] || DEFAULT_PROFILE;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (err) => reject(err.error || new Error("WebSocket error")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method && this.eventHandlers.has(msg.method)) {
        for (const fn of this.eventHandlers.get(msg.method)) fn(msg.params || {});
      }
    });
    this.ws.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  async send(method, params = {}, sessionId = undefined) {
    await this.ready;
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async eval(expression, sessionId = undefined) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Runtime evaluation failed");
    }
    return res.result?.value;
  }

  async clickPoint(x, y, sessionId = undefined) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId);
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function getVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function ensureChrome(chromePath, port, profileDir) {
  let ver = await getVersion(port);
  if (ver) return { ver, launched: false };

  launchChrome(chromePath, port, profileDir);

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    ver = await getVersion(port);
    if (ver) return { ver, launched: true };
    await sleep(500);
  }
  throw new Error(`Chrome did not expose CDP on port ${port} within 15s`);
}

async function connectBrowserCdp(chromePath, opts) {
  if (!opts.dedicated) {
    const activeWsUrl = readDevToolsActivePort();
    if (activeWsUrl) {
      console.error(
        "Connecting to logged-in Chrome via DevToolsActivePort (if Chrome shows a remote debugging Allow dialog, click Allow)...",
      );
      const client = new CdpClient(activeWsUrl);
      try {
        await client.ready;
        return { cdp: client, launched: false };
      } catch (err) {
        client.close();
        console.error(`DevToolsActivePort connection failed (${err.message}); falling back to dedicated Chrome profile...`);
      }
    }
  }
  const { ver, launched } = await ensureChrome(chromePath, opts.port, opts.profile);
  const client = new CdpClient(ver.webSocketDebuggerUrl);
  await client.ready;
  return { cdp: client, launched };
}

async function waitForPageState(cdp, sessionId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp.eval(
      `(() => {
        const href = location.href;
        const btns = Array.from(document.querySelectorAll("button, [role='button'], mat-card")).map(b => (b.innerText || b.getAttribute("aria-label") || "").trim());
        const hasComposer = btns.some(t => /Add speech block|Speaker 1/i.test(t)) || !!document.querySelector('[aria-label="Speech block text"], textarea[placeholder*="tags" i]');
        const hasLanding = btns.some(t => /Create new dialog/i.test(t));
        const hasSignIn = btns.some(t => /^Sign in$/i.test(t)) && !hasComposer && !hasLanding;
        return { href, hasComposer, hasLanding, hasSignIn, ready: document.readyState };
      })()`,
      sessionId,
    );

    if (state.href.includes("accounts.google.com") || state.hasSignIn) {
      return { status: "LOGIN_REQUIRED", state };
    }
    if (state.hasComposer || state.hasLanding) {
      return { status: "READY", state };
    }
    await sleep(500);
  }
  throw new Error("Timed out waiting for AI Studio Generate Speech UI");
}

async function clickButtonByText(cdp, sessionId, regexSource, flags = "i") {
  const rect = await cdp.eval(
    `(() => {
      const re = new RegExp(${JSON.stringify(regexSource)}, ${JSON.stringify(flags)});
      const els = Array.from(document.querySelectorAll("button, [role='button'], mat-card"));
      for (const el of els) {
        const label = ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).trim();
        if (!re.test(label)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && !el.disabled && el.getAttribute("aria-disabled") !== "true") {
          el.scrollIntoView({ block: "center" });
          const nr = el.getBoundingClientRect();
          return { x: nr.left + nr.width / 2, y: nr.top + nr.height / 2, label };
        }
      }
      return null;
    })()`,
    sessionId,
  );
  if (!rect) return null;
  await cdp.clickPoint(rect.x, rect.y, sessionId);
  return rect;
}

async function selectVoice(cdp, sessionId, voiceName) {
  await sleep(1000);
  const current = await cdp.eval(
    `(() => {
      const btns = Array.from(document.querySelectorAll("button, [role='button']"));
      const sp = btns.find(b => /Speaker\\s*1\\s*-/i.test(b.innerText || ""));
      if (!sp) return null;
      const r = sp.getBoundingClientRect();
      return { text: sp.innerText.trim(), x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    sessionId,
  );
  if (!current) throw new Error("Could not find Speaker 1 selector button");
  if (new RegExp(`\\b${voiceName.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "i").test(current.text)) {
    return;
  }

  const querySearchPt = () =>
    cdp.eval(
      `(() => {
        const inp = document.querySelector('input[aria-label="Search voices"], input[placeholder*="Search" i]');
        if (!inp) return null;
        inp.scrollIntoView({ block: "center" });
        const r = inp.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`,
      sessionId,
    );

  const clickVoiceOpener = async (preferSpeakerBtn = false) => {
    const pt = await cdp.eval(
      `(() => {
        const sp = Array.from(document.querySelectorAll("button, [role='button']")).find(b => /Speaker\\s*1\\s*-/i.test(b.innerText || ""));
        const gear = document.querySelector('button[aria-label="Open voice settings"]');
        const el = ${JSON.stringify(preferSpeakerBtn)} ? (sp || gear) : (gear || sp);
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        el.click();
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`,
      sessionId,
    );
    return pt;
  };

  let searchPt = await querySearchPt();
  if (!searchPt) {
    await clickVoiceOpener(false);
    await sleep(600);
    const searchStart = Date.now();
    const searchDeadline = searchStart + 12000;
    let retriedAt3 = false;
    let retriedAt6 = false;
    while (Date.now() < searchDeadline) {
      searchPt = await querySearchPt();
      if (searchPt) break;
      const elapsed = Date.now() - searchStart;
      if (!retriedAt3 && elapsed >= 3000) {
        retriedAt3 = true;
        await clickVoiceOpener(true);
      } else if (!retriedAt6 && elapsed >= 6000) {
        retriedAt6 = true;
        const pt = await clickVoiceOpener(true);
        if (pt) await cdp.clickPoint(pt.x, pt.y, sessionId);
      }
      await sleep(300);
    }
  }

  const findVoiceCardPt = () =>
    cdp.eval(
      `(() => {
        const target = ${JSON.stringify(voiceName.toLowerCase())};
        const isActionBtn = (btn) => {
          const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
          return /play|remix|favorite|close|search|new voice/.test(aria);
        };
        const spans = Array.from(document.querySelectorAll("span, div")).filter(
          (el) => (el.innerText || "").trim().toLowerCase() === target && el.children.length === 0,
        );
        for (const el of spans) {
          const btn = el.closest("button, [role='button']");
          if (btn && isActionBtn(btn)) continue;
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          if (r.width > 5 && r.height > 5) {
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }
        }
        return null;
      })()`,
      sessionId,
    );

  let cardPt = await findVoiceCardPt();
  if (!cardPt && searchPt) {
    await sleep(300);
    const liveSearchPt = await cdp.eval(
      `(() => {
        const inp = document.querySelector('input[aria-label="Search voices"], input[placeholder*="Search" i]');
        if (!inp) return null;
        const r = inp.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`,
      sessionId,
    );
    const targetPt = liveSearchPt || searchPt;
    await cdp.clickPoint(targetPt.x, targetPt.y, sessionId);
    await cdp.eval(
      `(() => {
        const inp = document.querySelector('input[aria-label="Search voices"], input[placeholder*="Search" i]');
        if (inp) {
          inp.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
          setter.call(inp, ${JSON.stringify(voiceName)});
          inp.dispatchEvent(new Event("input", { bubbles: true }));
        }
      })()`,
      sessionId,
    );

    const cardDeadline = Date.now() + 10000;
    while (Date.now() < cardDeadline) {
      cardPt = await findVoiceCardPt();
      if (cardPt) break;
      await sleep(300);
    }
  }

  if (!cardPt) throw new Error(`Voice "${voiceName}" not found in Speaker settings (searchFound=${Boolean(searchPt)})`);
  await cdp.clickPoint(cardPt.x, cardPt.y, sessionId);

  const isSelected = async () =>
    cdp.eval(
      `(() => {
        const target = ${JSON.stringify(voiceName)};
        const re = new RegExp("\\\\b" + target.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&") + "\\\\b", "i");
        const sp = Array.from(document.querySelectorAll("button, [role='button']")).find(b => /Speaker\\s*1\\s*-/i.test(b.innerText || ""));
        if (sp && re.test(sp.innerText || "")) return true;
        const body = document.body?.innerText || "";
        return /Current voice\\s*\\n\\s*[^\\n]*/i.test(body) && re.test((body.match(/Current voice[\\s\\S]{0,80}/i) || [""])[0]);
      })()`,
      sessionId,
    );

  await sleep(600);
  if (!(await isSelected())) {
    await cdp.eval(
      `(() => {
        const target = ${JSON.stringify(voiceName.toLowerCase())};
        const isActionBtn = (btn) => {
          const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
          return /play|remix|favorite|close|search|new voice/.test(aria);
        };
        const spans = Array.from(document.querySelectorAll("span, div")).filter(
          (el) => (el.innerText || "").trim().toLowerCase() === target && el.children.length === 0,
        );
        for (const el of spans) {
          const btn = el.closest("button, [role='button']");
          if (btn && !isActionBtn(btn)) { btn.click(); return true; }
        }
        return false;
      })()`,
      sessionId,
    );
  }

  let confirmed = false;
  const confirmDeadline = Date.now() + 3000;
  while (Date.now() < confirmDeadline) {
    if (await isSelected()) {
      confirmed = true;
      break;
    }
    await sleep(300);
  }
  if (!confirmed) throw new Error(`Voice selection did not confirm ${voiceName}`);

  const closePt = await cdp.eval(
    `(() => {
      const btn = document.querySelector('button[aria-label="Close"], button[aria-label="Close drawer"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`,
    sessionId,
  );
  if (closePt) {
    await cdp.clickPoint(closePt.x, closePt.y, sessionId);
    await sleep(300);
  } else {
    const drawerStillOpen = await cdp.eval(
      `!!document.querySelector('input[placeholder*="Search" i], input[aria-label*="Search voices" i]')`,
      sessionId,
    );
    if (drawerStillOpen) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
      await sleep(300);
    }
  }

  let updated = "";
  const verifyDeadline = Date.now() + 3000;
  while (Date.now() < verifyDeadline) {
    updated = await cdp.eval(
      `(() => {
        const btns = Array.from(document.querySelectorAll("button, [role='button']"));
        const sp = btns.find(b => /Speaker\\s*1\\s*-/i.test(b.innerText || ""));
        return sp ? sp.innerText.trim() : "";
      })()`,
      sessionId,
    );
    if (new RegExp(`\\b${voiceName.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b`, "i").test(updated)) {
      return;
    }
    await sleep(300);
  }
  throw new Error(`Voice did not switch to ${voiceName} (current: "${updated}")`);
}

async function runSelfCheck() {
  const chrome = findChrome();
  const ffprobe = spawnSync("ffprobe", ["-version"], { encoding: "utf8" });
  const parsed = parseArgs(["--input", "a.md", "--output", "b.wav", "--voice", "Enzo"]);
  const activeWs = readDevToolsActivePort();
  if (!chrome) throw new Error(chromeNotFoundMessage());
  if (ffprobe.status !== 0) throw new Error("ffprobe not available on PATH");
  if (parsed.voice !== "Enzo" || parsed.port !== 9238) throw new Error("Argument parser check failed");
  console.log(
    JSON.stringify({
      ok: true,
      selfCheck: true,
      chrome,
      node: process.version,
      devToolsActivePort: Boolean(activeWs),
    }),
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfCheck) {
    await runSelfCheck();
    return;
  }
  if (!opts.input || !opts.output) {
    throw new Error("Both --input and --output are required");
  }

  const inputPath = path.resolve(opts.input);
  const outputPath = path.resolve(opts.output);
  if (!fs.existsSync(inputPath)) throw new Error(`Input file not found: ${inputPath}`);
  const scriptText = fs.readFileSync(inputPath, "utf8").trim();
  if (!scriptText) throw new Error(`Input file is empty: ${inputPath}`);

  const chromePath = findChrome();
  if (!chromePath) throw new Error(chromeNotFoundMessage());

  const { cdp, launched } = await connectBrowserCdp(chromePath, opts);
  const { targetId } = await cdp.send("Target.createTarget", { url: TARGET_URL });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const infoRes = await cdp.send("Target.getTargetInfo", { targetId }).catch(() => ({}));
  const browserContextId = infoRes?.targetInfo?.browserContextId || undefined;
  await cdp.send("Target.activateTarget", { targetId }).catch(() => {});

  let closeTabOnExit = !opts.keepOpen;
  let changedDownloadBehavior = false;
  try {
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("DOM.enable", {}, sessionId);
    await cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});

    let loaded = await waitForPageState(cdp, sessionId);
    console.error("[1/6] Connected");
    if (loaded.status === "LOGIN_REQUIRED") {
      if (!opts.waitLogin) {
        closeTabOnExit = false;
        console.error("LOGIN_REQUIRED: Sign in to Google AI Studio once in the open Chrome window, then re-run this command.");
        process.exitCode = 2;
        return;
      }
      console.error(
        `LOGIN_REQUIRED: Silakan login Google AI Studio di jendela Chrome yang terbuka (script menunggu hingga ${opts.loginTimeout}s dan otomatis lanjut setelah login)...`,
      );
      await cdp.send("Target.activateTarget", { targetId }).catch(() => {});
      await cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});
      const loginDeadline = Date.now() + opts.loginTimeout * 1000;
      let signedIn = false;
      let nonGenerateTicks = 0;
      while (Date.now() < loginDeadline) {
        await sleep(2000);
        const st = await cdp
          .eval(
            `(() => {
              const href = location.href;
              const btns = Array.from(document.querySelectorAll("button, [role='button'], mat-card")).map(b => (b.innerText || b.getAttribute("aria-label") || "").trim());
              const hasComposer = btns.some(t => /Add speech block|Speaker 1/i.test(t)) || !!document.querySelector('[aria-label="Speech block text"], textarea[placeholder*="tags" i]');
              const hasLanding = btns.some(t => /Create new dialog/i.test(t));
              const hasSignIn = btns.some(t => /^Sign in$/i.test(t)) && !hasComposer && !hasLanding;
              return { href, hasComposer, hasLanding, hasSignIn };
            })()`,
            sessionId,
          )
          .catch(() => null);
        if (!st) continue;
        if (st.hasComposer || st.hasLanding) {
          loaded = { status: "READY", state: st };
          signedIn = true;
          break;
        }
        if (!st.href.includes("accounts.google.com") && !st.hasSignIn && st.href.includes("aistudio.google.com")) {
          nonGenerateTicks++;
          if (nonGenerateTicks >= 2 && !st.href.includes("/generate-speech")) {
            await cdp.send("Page.navigate", { url: TARGET_URL }, sessionId).catch(() => {});
            nonGenerateTicks = 0;
          }
        } else {
          nonGenerateTicks = 0;
        }
      }
      if (!signedIn) {
        closeTabOnExit = false;
        console.error("LOGIN_REQUIRED: Timed out waiting for Google AI Studio login.");
        process.exitCode = 2;
        return;
      }
      console.error("[1/6] Login detected, continuing...");
    }

    await clickButtonByText(cdp, sessionId, "^No thanks$");
    await sleep(300);

    if (loaded.state.hasLanding && !loaded.state.hasComposer) {
      await clickButtonByText(cdp, sessionId, "Create new dialog");
      await waitForPageState(cdp, sessionId, 15000);
      await sleep(500);
    }
    console.error("[2/6] Composer ready");

    if (opts.model) {
      const hasModel = await cdp.eval(`document.body.innerText.includes(${JSON.stringify(opts.model)})`, sessionId);
      if (!hasModel) {
        await clickButtonByText(cdp, sessionId, "Gemini .* TTS");
        await sleep(500);
        await clickButtonByText(cdp, sessionId, "^Audio$");
        await sleep(400);
        await clickButtonByText(cdp, sessionId, opts.model.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&"));
        await sleep(500);
      }
    }

    await selectVoice(cdp, sessionId, opts.voice);
    console.error(`[3/6] Voice set (${opts.voice})`);

    if (opts.style) {
      await clickButtonByText(cdp, sessionId, "^Style$");
      await sleep(400);
      const pickedPreset = await clickButtonByText(
        cdp,
        sessionId,
        `^${opts.style.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\b`,
      );
      if (!pickedPreset) {
        const styleBox = await cdp.eval(
          `(() => {
            const el = document.querySelector('input[placeholder*="voice style" i], textarea[placeholder*="voice style" i]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`,
          sessionId,
        );
        if (styleBox) {
          await cdp.clickPoint(styleBox.x, styleBox.y, sessionId);
          await cdp.send("Input.insertText", { text: opts.style }, sessionId);
        }
      }
      await sleep(300);
    }

    const boxPt = await cdp.eval(
      `(() => {
        const el = document.querySelector('[aria-label="Speech block text"], textarea[placeholder*="tags" i], [contenteditable="true"]');
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      sessionId,
    );
    if (!boxPt) throw new Error("Speech block text input not found");

    await cdp.clickPoint(boxPt.x, boxPt.y, sessionId);
    await cdp.eval(
      `(() => {
        const el = document.querySelector('[aria-label="Speech block text"], textarea[placeholder*="tags" i], [contenteditable="true"]');
        if (el) {
          el.focus();
          if ("value" in el) { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); }
          else { document.execCommand("selectAll", false, null); document.execCommand("delete", false, null); }
        }
      })()`,
      sessionId,
    );
    await cdp.send("Input.insertText", { text: scriptText }, sessionId);
    console.error(`[4/6] Script inserted (${scriptText.length} chars)`);
    await sleep(400);

    const runClicked = await clickButtonByText(cdp, sessionId, "^Run(\\s|$)");
    if (!runClicked) throw new Error("Run button not found or disabled");
    console.error("[5/6] Run clicked");
    await sleep(1500);

    const genDeadline = Date.now() + 180000;
    let dlInfo = null;
    let prevTimeText = "";
    while (Date.now() < genDeadline) {
      const check = await cdp.eval(
        `(() => {
          const allBtns = Array.from(document.querySelectorAll("button, [role='button']"));
          const isVisible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const hasStop = allBtns.some(b => /^\\s*Stop\\b/i.test((b.innerText || b.getAttribute("aria-label") || "").trim()) && isVisible(b));
          const runBtn = allBtns.find(b => /^Run(\\s|$)/i.test((b.innerText || "").trim()) && isVisible(b));
          const runReady = !!runBtn && !runBtn.disabled && runBtn.getAttribute("aria-disabled") !== "true";
          const dlBtns = Array.from(document.querySelectorAll('button[aria-label="Download"]')).filter(b => !b.disabled && isVisible(b));
          const dl = dlBtns.length ? dlBtns[dlBtns.length - 1] : null;
          const err = Array.from(document.querySelectorAll('[role="alert"]')).map(a => a.innerText.trim()).filter(Boolean);
          if (!hasStop && runReady && dl) {
            const container = dl.closest('[role="region"], footer, div') || dl.parentElement;
            const nearText = (container?.innerText || "").trim();
            const times = (nearText.match(/\\b\\d+:\\d{2}\\b/g) || []).filter(t => t !== "0:00");
            if (times.length > 0) {
              return { ready: true, timeText: times[times.length - 1], err };
            }
          }
          return { ready: false, err };
        })()`,
        sessionId,
      );
      if (check.err?.length && !check.ready) {
        throw new Error(`AI Studio error during generation: ${check.err.join(" | ")}`);
      }
      if (check.ready) {
        if (check.timeText === prevTimeText) {
          dlInfo = check;
          break;
        }
        prevTimeText = check.timeText;
      } else {
        prevTimeText = "";
      }
      await sleep(1000);
    }
    if (!dlInfo) throw new Error("Timed out waiting for audio Download button");
    await sleep(400);
    const dlPt = await cdp.eval(
      `(() => {
        const dlBtns = Array.from(document.querySelectorAll('button[aria-label="Download"]')).filter(b => {
          const r = b.getBoundingClientRect();
          return !b.disabled && r.width > 0 && r.height > 0;
        });
        const dl = dlBtns.length ? dlBtns[dlBtns.length - 1] : null;
        if (!dl) return null;
        dl.scrollIntoView({ block: "center" });
        const r = dl.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, vw: window.innerWidth, vh: window.innerHeight };
      })()`,
      sessionId,
    );
    if (!dlPt) throw new Error("Download button disappeared before click");
    console.error(`[5/6] Player ready (${dlInfo.timeText}, dl=${Math.round(dlPt.x)},${Math.round(dlPt.y)}, vp=${dlPt.vw}x${dlPt.vh})`);

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const tempDir = path.resolve(path.join(path.dirname(outputPath), ".aistudio_dl_tmp"));
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });
    const userDownloadsDir = path.join(process.env.USERPROFILE || "", "Downloads");

    let dlBeginEvent = null;
    let dlProgressEvent = null;
    cdp.on("Browser.downloadWillBegin", (ev) => {
      dlBeginEvent = ev;
      console.error(`downloadWillBegin: ${ev.suggestedFilename} (${ev.url?.slice(0, 40)})`);
    });
    cdp.on("Browser.downloadProgress", (ev) => {
      dlProgressEvent = ev;
      if (ev.state === "completed" || ev.state === "canceled") {
        console.error(`downloadProgress: ${ev.state} ${ev.filePath || ""}`);
      }
    });

    try {
      const dlParams = { behavior: "allow", downloadPath: tempDir, eventsEnabled: true };
      if (browserContextId) {
        try {
          await cdp.send("Browser.setDownloadBehavior", { ...dlParams, browserContextId });
        } catch (err) {
          console.error(`setDownloadBehavior with browserContextId failed (${err.message}); retrying without browserContextId...`);
          await cdp.send("Browser.setDownloadBehavior", dlParams);
        }
      } else {
        await cdp.send("Browser.setDownloadBehavior", dlParams);
      }
      changedDownloadBehavior = true;

      const clickTs = Date.now() - 1000;
      await cdp.send("Target.activateTarget", { targetId }).catch(() => {});
      await cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});
      await cdp.clickPoint(dlPt.x, dlPt.y, sessionId);
      await sleep(2000);
      if (!dlBeginEvent) {
        await cdp.eval(
          `(() => {
            const dlBtns = Array.from(document.querySelectorAll('button[aria-label="Download"]')).filter(b => {
              const r = b.getBoundingClientRect();
              return !b.disabled && r.width > 0 && r.height > 0;
            });
            const dl = dlBtns.length ? dlBtns[dlBtns.length - 1] : null;
            dl?.click();
          })()`,
          sessionId,
        );
      }

      let downloaded = null;
      let lastSize = -1;
      let lastFallbackSize = -1;
      const dlDeadline = Date.now() + 30000;
      while (Date.now() < dlDeadline) {
        if (dlProgressEvent?.state === "completed" && dlProgressEvent.filePath && fs.existsSync(dlProgressEvent.filePath)) {
          downloaded = dlProgressEvent.filePath;
          break;
        }
        if (dlProgressEvent?.state === "canceled") {
          throw new Error("Chrome canceled the download");
        }
        const files = fs
          .readdirSync(tempDir)
          .filter((f) => !f.endsWith(".crdownload") && !f.endsWith(".tmp"));
        if (files.length > 0) {
          const candidate = path.join(tempDir, files[0]);
          const size = fs.statSync(candidate).size;
          if (size > 10240 && size === lastSize) {
            downloaded = candidate;
            break;
          }
          lastSize = size;
        }
        if (userDownloadsDir && fs.existsSync(userDownloadsDir)) {
          const recent = fs
            .readdirSync(userDownloadsDir)
            .filter((f) => /Generated Audio.*\.wav$/i.test(f))
            .map((f) => {
              const full = path.join(userDownloadsDir, f);
              return { full, st: fs.statSync(full) };
            })
            .filter((x) => x.st.mtimeMs >= clickTs && x.st.size > 10240)
            .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
          if (recent.length > 0) {
            const size = recent[0].st.size;
            if (size === lastFallbackSize) {
              downloaded = recent[0].full;
              break;
            }
            lastFallbackSize = size;
          }
        }
        await sleep(500);
      }
      if (!downloaded) {
        throw new Error(
          `Timed out waiting for Chrome download file to complete (begin=${Boolean(dlBeginEvent)}, state=${dlProgressEvent?.state || "none"})`,
        );
      }

      if (path.extname(downloaded).toLowerCase() === path.extname(outputPath).toLowerCase()) {
        fs.copyFileSync(downloaded, outputPath);
      } else {
        const conv = spawnSync("ffmpeg", ["-y", "-i", downloaded, outputPath], { encoding: "utf8" });
        if (conv.status !== 0) throw new Error(`ffmpeg conversion failed: ${conv.stderr}`);
      }
      console.error(`[6/6] Download saved (${outputPath})`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    const probe = spawnSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-show_entries", "stream=codec_name,sample_rate,channels", "-of", "json", outputPath],
      { encoding: "utf8" },
    );
    if (probe.status !== 0) throw new Error(`ffprobe failed: ${probe.stderr}`);
    const meta = JSON.parse(probe.stdout);
    const stream = meta.streams?.[0] || {};
    console.log(
      JSON.stringify({
        ok: true,
        output: outputPath,
        bytes: fs.statSync(outputPath).size,
        duration: Number(meta.format?.duration || 0),
        codec: stream.codec_name || null,
        sample_rate: Number(stream.sample_rate || 0),
        channels: Number(stream.channels || 0),
      }),
    );
  } finally {
    if (changedDownloadBehavior) {
      const resetParams = { behavior: "default" };
      if (browserContextId) resetParams.browserContextId = browserContextId;
      await cdp.send("Browser.setDownloadBehavior", resetParams).catch(() => {});
    }
    if (closeTabOnExit) {
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
    if (launched && !opts.keepOpen) {
      await cdp.send("Browser.close").catch(() => {});
      await sleep(1500);
    }
    cdp.close();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
