#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_PROFILE,
  chromeNotFoundMessage,
  extractZip,
  findChrome,
  launchChrome,
} from "./chrome_env.mjs";

const FLOW_URL = "https://flow.google.com/";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function parseArgs(argv) {
  const opts = {
    input: "",
    outputDir: "",
    aspect: "",
    model: "Nano Banana 3",
    res: "",
    thinking: "",
    downloadTier: "original",
    agentBatch: true,
    downloadOnly: false,
    projectUrl: "",
    projectName: "",
    only: null,
    limit: 0,
    skipExisting: true,
    port: 9238,
    profile: DEFAULT_PROFILE,
    loginTimeout: 300,
    dryRun: false,
    selfCheck: false,
    keepOpen: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-check") opts.selfCheck = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--keep-open") opts.keepOpen = true;
    else if (a === "--manual") opts.agentBatch = false;
    else if (a === "--download-only") opts.downloadOnly = true;
    else if (a === "--no-skip-existing") opts.skipExisting = false;
    else if (a === "--input") opts.input = argv[++i] || "";
    else if (a === "--output-dir") opts.outputDir = argv[++i] || "";
    else if (a === "--aspect") opts.aspect = argv[++i] || "";
    else if (a === "--model") opts.model = argv[++i] || "Nano Banana 3";
    else if (a === "--res") opts.res = (argv[++i] || "").toLowerCase();
    else if (a === "--thinking") opts.thinking = argv[++i] || "";
    else if (a === "--download-tier") opts.downloadTier = (argv[++i] || "original").toLowerCase();
    else if (a === "--project-url") opts.projectUrl = argv[++i] || "";
    else if (a === "--project-name") opts.projectName = argv[++i] || "";
    else if (a === "--only") {
      opts.only = new Set(
        (argv[++i] || "")
          .split(",")
          .map((n) => Number(n.trim()))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    } else if (a === "--limit") opts.limit = Number(argv[++i] || 0);
    else if (a === "--port") opts.port = Number(argv[++i] || 9238);
    else if (a === "--profile") opts.profile = argv[++i] || DEFAULT_PROFILE;
    else if (a === "--login-timeout") opts.loginTimeout = Number(argv[++i] || 300);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function parseBatchPrompts(rawText) {
  let body = rawText;
  const fenceMatches = [...rawText.matchAll(/```[^\n]*\r?\n([\s\S]*?)```/g)];
  const numberedFence = fenceMatches.find((m) => /^\s*1\.\s+/m.test(m[1]));
  if (numberedFence) body = numberedFence[1];

  const lines = body.split(/\r?\n/);
  const preLines = [];
  const items = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!current && /^\/batch\b/i.test(line)) continue;

    const named = line.match(/^(\d+)\.\s+`?([^\s`—–:]+\.(?:png|jpg|jpeg|webp))`?\s*(?:—|–|-|:)\s+(.+)$/i);
    const plain = !named && line.match(/^(\d+)\.\s+(.+)$/);

    if (named) {
      if (current) items.push(current);
      current = { index: Number(named[1]), filename: named[2], desc: named[3].trim() };
    } else if (plain) {
      if (current) items.push(current);
      const idx = Number(plain[1]);
      current = { index: idx, filename: `${String(idx).padStart(2, "0")}.png`, desc: plain[2].trim() };
    } else if (current) {
      if (line) current.desc += ` ${line}`;
    } else if (line) {
      preLines.push(line);
    }
  }
  if (current) items.push(current);
  if (!items.length) throw new Error("No numbered prompts found in input file");

  const globalPrefix = preLines.join("\n\n").trim();
  const aspectMatch = (globalPrefix || rawText).match(/\b(16:9|9:16|4:3|3:4|1:1)\b/);
  const detectedAspect = aspectMatch ? aspectMatch[1] : "16:9";

  return {
    globalPrefix,
    detectedAspect,
    items: items.map((it) => ({
      ...it,
      prompt: globalPrefix ? `${globalPrefix}\n\n${it.desc}` : it.desc,
    })),
  };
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
      for (const { reject } of this.pending.values()) reject(new Error("CDP WebSocket closed"));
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
    const res = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || "Runtime evaluation failed");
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
    return res.ok ? await res.json() : null;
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

async function waitForFlowReady(cdp, sessionId, loginTimeoutSec) {
  const deadline = Date.now() + 25000;
  let needsLogin = false;
  while (Date.now() < deadline) {
    const st = await cdp.eval(
      `(() => {
        const href = location.href;
        const btns = Array.from(document.querySelectorAll("button, a, [role='button'], [role='tab']")).map(
          el => ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).trim()
        );
        const signedIn = !!document.querySelector('button[aria-label="Settings trigger"], a[aria-label*="Google Account" i], button[aria-label="Flow agent"]');
        const signInBtn = btns.some(t => /^Sign in\\b/i.test(t)) && !signedIn;
        return { href, signedIn, signInBtn };
      })()`,
      sessionId,
    );
    if (st.signedIn) return st;
    if (st.href.includes("accounts.google.com") || st.signInBtn) {
      needsLogin = true;
      break;
    }
    await sleep(500);
  }
  if (!needsLogin) throw new Error("Timed out waiting for Google Flow UI");

  console.error(`LOGIN_REQUIRED: Sign in to Google Flow in the open Chrome window (waiting up to ${loginTimeoutSec}s)...`);
  const loginDeadline = Date.now() + loginTimeoutSec * 1000;
  while (Date.now() < loginDeadline) {
    await sleep(2000);
    const st = await cdp
      .eval(
        `(() => ({
          href: location.href,
          signedIn: !!document.querySelector('button[aria-label="Settings trigger"], a[aria-label*="Google Account" i], button[aria-label="Flow agent"]'),
        }))()`,
        sessionId,
      )
      .catch(() => null);
    if (st?.signedIn) return st;
  }
  throw new Error("Timed out waiting for Google Flow sign-in");
}

async function clickSelector(cdp, sessionId, selector) {
  const pt = await cdp.eval(
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !el.disabled ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`,
    sessionId,
  );
  if (!pt) return false;
  await cdp.clickPoint(pt.x, pt.y, sessionId);
  return true;
}

async function clickMatching(cdp, sessionId, selector, regexSource, flags = "i") {
  const pt = await cdp.eval(
    `(() => {
      const re = new RegExp(${JSON.stringify(regexSource)}, ${JSON.stringify(flags)});
      for (const el of document.querySelectorAll(${JSON.stringify(selector)})) {
        const lbl = ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).trim();
        if (!re.test(lbl)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && !el.disabled && el.getAttribute("aria-disabled") !== "true") {
          el.scrollIntoView({ block: "center" });
          const nr = el.getBoundingClientRect();
          return { x: nr.left + nr.width / 2, y: nr.top + nr.height / 2, lbl };
        }
      }
      return null;
    })()`,
    sessionId,
  );
  if (!pt) return null;
  await cdp.clickPoint(pt.x, pt.y, sessionId);
  return pt;
}

async function createNewProject(cdp, sessionId, projectName) {
  await clickMatching(cdp, sessionId, 'button, [role="tab"]', "\\bProjects\\b");
  let clickedNew = null;
  const waitNew = Date.now() + 10000;
  while (Date.now() < waitNew) {
    clickedNew = await clickMatching(cdp, sessionId, "button", "\\bNew project\\b");
    if (clickedNew) break;
    await sleep(400);
  }
  if (!clickedNew) throw new Error("Could not find 'New project' button");

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const href = await cdp.eval(`location.href`, sessionId);
    if (/\/project\/[^/?#]+/.test(href)) {
      await sleep(1200);
      if (projectName) {
        const titleBox = await cdp.eval(
          `(() => {
            const el = document.querySelector('input[aria-label*="title" i], input[aria-label*="project" i]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
          })()`,
          sessionId,
        );
        if (titleBox) {
          await cdp.clickPoint(titleBox.x, titleBox.y, sessionId);
          await cdp.eval(
            `(() => {
              const el = document.querySelector('input[aria-label*="title" i], input[aria-label*="project" i]');
              if (el) { el.focus(); el.select && el.select(); }
            })()`,
            sessionId,
          );
          await cdp.send("Input.insertText", { text: projectName }, sessionId);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
          await sleep(400);
        }
      }
      return href;
    }
    await sleep(400);
  }
  throw new Error("Timed out waiting for new Flow project URL");
}

async function ensureManualImageSettings(cdp, sessionId, opts, aspect) {
  const agentState = await cdp.eval(
    `document.querySelector('button[aria-label="Flow agent"]')?.getAttribute("aria-pressed") || null`,
    sessionId,
  );
  if (agentState === "true") {
    await clickSelector(cdp, sessionId, 'button[aria-label="Flow agent"]');
    await sleep(700);
  }

  const opened = await clickSelector(cdp, sessionId, 'button[aria-label="Settings trigger"]');
  if (!opened) throw new Error("Settings trigger button not found");
  await sleep(600);

  await clickMatching(cdp, sessionId, '[role="radio"], button', "\\bImage\\b");
  await sleep(300);

  const curAspect = await cdp.eval(
    `document.querySelector('button[aria-label^="Aspect ratio"]')?.getAttribute("aria-label") || ""`,
    sessionId,
  );
  if (aspect && !curAspect.includes(aspect)) {
    if (await clickSelector(cdp, sessionId, 'button[aria-label^="Aspect ratio"]')) {
      await sleep(350);
      await clickMatching(cdp, sessionId, '[role="menuitem"], [role="option"], button', escRe(aspect));
      await sleep(300);
    }
  }

  if (opts.model) {
    const curModel = await cdp.eval(
      `document.querySelector('button[aria-label="Select model family"]')?.innerText || ""`,
      sessionId,
    );
    if (!curModel.toLowerCase().includes(opts.model.toLowerCase())) {
      if (await clickSelector(cdp, sessionId, 'button[aria-label="Select model family"]')) {
        await sleep(400);
        await clickMatching(cdp, sessionId, '[role="menuitem"], [role="option"], button', escRe(opts.model));
        await sleep(350);
      }
    }
  }

  if (opts.res) {
    await clickMatching(cdp, sessionId, '[role="radio"], button', `^${escRe(opts.res)}$`);
    await sleep(250);
  }
  if (opts.thinking) {
    await clickMatching(cdp, sessionId, '[role="radio"], button', `^${escRe(opts.thinking)}$`);
    await sleep(250);
  }
  await clickMatching(cdp, sessionId, '[role="radio"], button', "^x1$");
  await sleep(250);

  const creditInfo = await cdp.eval(
    `(() => {
      const m = (document.body?.innerText || "").match(/Generating will use[^\\n]+/i);
      return m ? m[0].trim() : "";
    })()`,
    sessionId,
  );
  if (creditInfo) console.error(`[settings] ${creditInfo}`);

  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
  await sleep(400);
}

async function generateAndDownloadOne(cdp, sessionId, item, outputPath, tempDir, downloadTier, state) {
  const seenSrcs = await cdp.eval(
    `Array.from(document.querySelectorAll('img[alt*="Tile displaying" i]')).map(i => i.src)`,
    sessionId,
  );

  const boxPt = await cdp.eval(
    `(() => {
      const el = document.querySelector('[role="textbox"][aria-label*="What do you want to create" i], [role="textbox"][contenteditable="true"]');
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    sessionId,
  );
  if (!boxPt) throw new Error("Prompt textbox not found");

  await cdp.clickPoint(boxPt.x, boxPt.y, sessionId);
  await cdp.eval(
    `(() => {
      const el = document.querySelector('[role="textbox"][aria-label*="What do you want to create" i], [role="textbox"][contenteditable="true"]');
      if (el) {
        el.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
    })()`,
    sessionId,
  );
  await cdp.send("Input.insertText", { text: item.prompt }, sessionId);
  await sleep(300);

  const started = await clickSelector(cdp, sessionId, 'button[aria-label="Start generation"]');
  if (!started) throw new Error("Start generation button not found or disabled");

  let newImgSrc = null;
  const genDeadline = Date.now() + 120000;
  while (Date.now() < genDeadline) {
    const res = await cdp.eval(
      `(() => {
        const seen = new Set(${JSON.stringify(seenSrcs)});
        const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map(a => (a.innerText || "").trim()).filter(Boolean);
        for (const im of document.querySelectorAll('img[alt*="Tile displaying" i]')) {
          if (!seen.has(im.src) && im.complete && im.naturalWidth > 200) {
            return { src: im.src, nw: im.naturalWidth, nh: im.naturalHeight, alerts };
          }
        }
        return { src: null, alerts };
      })()`,
      sessionId,
    );
    if (res.src) {
      newImgSrc = res.src;
      break;
    }
    if (res.alerts?.some((a) => /policy|error|failed|limit|credit|quota/i.test(a))) {
      throw new Error(`Flow generation alert: ${res.alerts.join(" | ")}`);
    }
    await sleep(1500);
  }
  if (!newImgSrc) throw new Error(`Timed out waiting for generated image (${item.filename})`);

  const cardPt = await cdp.eval(
    `(() => {
      const im = Array.from(document.querySelectorAll('img[alt*="Tile displaying" i]')).find(i => i.src === ${JSON.stringify(newImgSrc)});
      if (!im) return null;
      im.scrollIntoView({ block: "center" });
      const ir = im.getBoundingClientRect();
      let p = im.parentElement;
      for (let i = 0; i < 6 && p; i++) {
        const more = p.querySelector('button[aria-label="More options"]');
        if (more) {
          const mr = more.getBoundingClientRect();
          return {
            ix: ir.left + ir.width / 2,
            iy: ir.top + ir.height / 2,
            mx: mr.left + mr.width / 2,
            my: mr.top + mr.height / 2,
          };
        }
        p = p.parentElement;
      }
      return null;
    })()`,
    sessionId,
  );
  if (!cardPt) throw new Error("Generated card More options button not found");

  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cardPt.ix, y: cardPt.iy }, sessionId);
  await sleep(250);
  const morePt = await cdp.eval(
    `(() => {
      const im = Array.from(document.querySelectorAll('img[alt*="Tile displaying" i]')).find(i => i.src === ${JSON.stringify(newImgSrc)});
      let p = im?.parentElement;
      for (let i = 0; i < 6 && p; i++) {
        const more = p.querySelector('button[aria-label="More options"]');
        if (more) {
          const r = more.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        p = p.parentElement;
      }
      return null;
    })()`,
    sessionId,
  );
  await cdp.clickPoint(morePt ? morePt.x : cardPt.mx, morePt ? morePt.y : cardPt.my, sessionId);
  await sleep(500);

  const dlMenuPt = await cdp.eval(
    `(() => {
      const dl = Array.from(document.querySelectorAll('[role="menuitem"], [role="menu"] button')).find(el => /Download/i.test(el.innerText || ""));
      if (!dl) return null;
      const r = dl.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    sessionId,
  );
  if (!dlMenuPt) throw new Error("Download menu item not found");

  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: dlMenuPt.x, y: dlMenuPt.y }, sessionId);
  await cdp.eval(
    `(() => {
      const dl = Array.from(document.querySelectorAll('[role="menuitem"], [role="menu"] button')).find(el => /Download/i.test(el.innerText || ""));
      if (dl) {
        dl.dispatchEvent(new MouseEvent("pointerenter", { bubbles: true }));
        dl.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        dl.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      }
    })()`,
    sessionId,
  );
  await sleep(600);

  const tierRegex =
    downloadTier === "4k" ? "\\b4K\\b" : downloadTier === "2k" ? "\\b2K\\b" : "Original size";
  let pickedTier = await clickMatching(cdp, sessionId, '[role="menuitem"]', tierRegex);
  if (!pickedTier) {
    await cdp.clickPoint(dlMenuPt.x, dlMenuPt.y, sessionId);
    await sleep(500);
    pickedTier = await clickMatching(cdp, sessionId, '[role="menuitem"]', tierRegex);
  }

  for (const f of fs.readdirSync(tempDir)) fs.rmSync(path.join(tempDir, f), { recursive: true, force: true });
  state.dlDone = null;
  state.dlCanceled = false;

  if (!pickedTier) {
    await cdp.clickPoint(dlMenuPt.x, dlMenuPt.y, sessionId);
  }

  let downloaded = null;
  let lastSize = -1;
  const dlDeadline = Date.now() + 45000;
  while (Date.now() < dlDeadline) {
    if (state.dlDone && fs.existsSync(state.dlDone)) {
      downloaded = state.dlDone;
      break;
    }
    if (state.dlCanceled) throw new Error(`Download canceled for ${item.filename}`);
    const files = fs.readdirSync(tempDir).filter((f) => !f.endsWith(".crdownload") && !f.endsWith(".tmp"));
    if (files.length > 0) {
      const cand = path.join(tempDir, files[0]);
      const sz = fs.statSync(cand).size;
      if (sz > 5120 && sz === lastSize) {
        downloaded = cand;
        break;
      }
      lastSize = sz;
    }
    await sleep(500);
  }
  if (!downloaded) throw new Error(`Timed out waiting for download of ${item.filename}`);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (path.extname(downloaded).toLowerCase() === path.extname(outputPath).toLowerCase()) {
    fs.copyFileSync(downloaded, outputPath);
  } else {
    const conv = spawnSync("ffmpeg", ["-y", "-i", downloaded, outputPath], { encoding: "utf8" });
    if (conv.status !== 0) throw new Error(`ffmpeg conversion failed: ${conv.stderr}`);
  }
  for (const f of fs.readdirSync(tempDir)) fs.rmSync(path.join(tempDir, f), { recursive: true, force: true });

  const probe = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=width,height", "-of", "json", outputPath],
    { encoding: "utf8" },
  );
  const meta = probe.status === 0 ? JSON.parse(probe.stdout) : {};
  const st = meta.streams?.[0] || {};
  return {
    filename: item.filename,
    output: outputPath,
    bytes: fs.statSync(outputPath).size,
    width: Number(st.width || 0),
    height: Number(st.height || 0),
  };
}

function collectFilesRec(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesRec(full));
    else out.push(full);
  }
  return out;
}

function probeImage(filePath) {
  const probe = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=width,height", "-of", "json", filePath],
    { encoding: "utf8" },
  );
  const meta = probe.status === 0 ? JSON.parse(probe.stdout) : {};
  const st = meta.streams?.[0] || {};
  return {
    bytes: fs.statSync(filePath).size,
    width: Number(st.width || 0),
    height: Number(st.height || 0),
  };
}

function saveImageFile(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (path.extname(srcPath).toLowerCase() === path.extname(destPath).toLowerCase()) {
    fs.copyFileSync(srcPath, destPath);
  } else {
    const conv = spawnSync("ffmpeg", ["-y", "-i", srcPath, destPath], { encoding: "utf8" });
    if (conv.status !== 0) throw new Error(`ffmpeg conversion failed: ${conv.stderr}`);
  }
}

async function runAgentBatchAndDownloadZip(cdp, sessionId, parsed, queue, outputDir, tempDir, dlState) {
  const agentState = await cdp.eval(
    `document.querySelector('button[aria-label="Flow agent"]')?.getAttribute("aria-pressed") || null`,
    sessionId,
  );
  if (agentState !== "true") {
    const toggled = await clickSelector(cdp, sessionId, 'button[aria-label="Flow agent"]');
    if (!toggled) throw new Error("Flow agent toggle button not found");
    await sleep(700);
    const after = await cdp.eval(
      `document.querySelector('button[aria-label="Flow agent"]')?.getAttribute("aria-pressed") || null`,
      sessionId,
    );
    if (after !== "true") throw new Error("Failed to enable Flow agent mode");
  }

  const batchLines = ["/batch"];
  if (parsed.globalPrefix) batchLines.push("", parsed.globalPrefix);
  batchLines.push("", ...queue.map((it, idx) => `${idx + 1}. ${it.filename} — ${it.desc}`));
  const batchText = batchLines.join("\n");

  const seenSrcs = await cdp.eval(
    `Array.from(document.querySelectorAll('img[alt*="Tile displaying" i]')).map(i => i.src)`,
    sessionId,
  );

  const boxPt = await cdp.eval(
    `(() => {
      const el = document.querySelector('[role="textbox"][aria-label*="Describe your goal" i], [role="textbox"][contenteditable="true"]');
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    sessionId,
  );
  if (!boxPt) throw new Error("Flow Agent chat textbox not found");

  await cdp.clickPoint(boxPt.x, boxPt.y, sessionId);
  await cdp.eval(
    `(() => {
      const el = document.querySelector('[role="textbox"][aria-label*="Describe your goal" i], [role="textbox"][contenteditable="true"]');
      if (el) {
        el.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
    })()`,
    sessionId,
  );
  await cdp.send("Input.insertText", { text: batchText }, sessionId);
  console.error(`[batch] Pasted ${queue.length} prompts (${batchText.length} chars) into Flow Agent chat`);
  await sleep(500);

  const started = await clickSelector(
    cdp,
    sessionId,
    'button[aria-label="Start generation"], button[aria-label*="Send" i], button[aria-label*="Submit" i]',
  );
  if (!started) {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
  }
  console.error("[batch] Submitted; waiting for generated tiles...");

  const discovered = new Set();
  const waitMs = Math.max(300, queue.length * 45) * 1000;
  const deadline = Date.now() + waitMs;
  let lastCount = 0;
  let lastChangeAt = Date.now();
  let idleSince = null;
  let loggedZeroIdle = false;

  while (Date.now() < deadline) {
    const snap = await cdp.eval(
      `(() => {
        const seen = new Set(${JSON.stringify(seenSrcs)});
        const readySrcs = [];
        for (const im of document.querySelectorAll('img[alt*="Tile displaying" i]')) {
          if (!seen.has(im.src) && im.complete && im.naturalWidth > 200) readySrcs.push(im.src);
        }
        const active = Array.from(document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="Cancel" i], [role="progressbar"]'))
          .some(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map(a => (a.innerText || "").trim()).filter(Boolean);
        return { readySrcs, active, alerts };
      })()`,
      sessionId,
    );

    for (const s of snap.readySrcs) discovered.add(s);
    const count = discovered.size;
    if (count !== lastCount) {
      console.error(`[batch] ${count}/${queue.length} tiles ready`);
      lastCount = count;
      lastChangeAt = Date.now();
    }

    if (snap.active) idleSince = null;
    else if (!idleSince) idleSince = Date.now();

    if (count >= queue.length && ((idleSince && Date.now() - idleSince >= 6000) || Date.now() - lastChangeAt >= 12000)) {
      break;
    }
    if (count > 0 && idleSince && Date.now() - idleSince >= 30000 && Date.now() - lastChangeAt >= 30000) {
      console.error(`[batch] Idle with ${count}/${queue.length} tiles; proceeding to Download project`);
      break;
    }
    if (count === 0 && !snap.active && Date.now() - lastChangeAt >= 25000 && !loggedZeroIdle) {
      loggedZeroIdle = true;
      const diag = await cdp.eval(
        `(() => {
          const btns = Array.from(document.querySelectorAll("button")).filter(b => b.getBoundingClientRect().width > 0).map(b => (b.innerText || b.getAttribute("aria-label") || "").trim()).filter(Boolean).slice(0, 25);
          return { text: (document.body?.innerText || "").slice(-800), btns };
        })()`,
        sessionId,
      );
      console.error(`[batch] Still 0 tiles and idle after 25s; UI snapshot: ${JSON.stringify(diag)}`);
    }
    await sleep(3000);
  }

  if (discovered.size === 0) {
    throw new Error("Timed out waiting for Flow Agent /batch tiles (0 tiles generated)");
  }

  return downloadProjectZipAndExtract(cdp, sessionId, queue, outputDir, tempDir, dlState);
}

async function downloadProjectZipAndExtract(cdp, sessionId, queue, outputDir, tempDir, dlState) {
  for (const f of fs.readdirSync(tempDir)) fs.rmSync(path.join(tempDir, f), { recursive: true, force: true });
  dlState.dlDone = null;
  dlState.dlCanceled = false;

  const topMorePt = await cdp.eval(
    `(() => {
      const bs = Array.from(document.querySelectorAll('button[aria-label="More options"]'))
        .filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top < 100; })
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      if (!bs.length) return null;
      const r = bs[0].getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
    sessionId,
  );
  if (!topMorePt) throw new Error("Top-right 'More options' button not found");
  await cdp.clickPoint(topMorePt.x, topMorePt.y, sessionId);
  await sleep(500);

  const clickedDlProj = await clickMatching(cdp, sessionId, '[role="menuitem"], [role="menu"] button', "Download project");
  if (!clickedDlProj) throw new Error("'Download project' menu item not found");
  console.error("[zip] Clicked Download project; checking confirmation modal...");

  let confirmPt = null;
  const modalDeadline = Date.now() + 5000;
  while (Date.now() < modalDeadline) {
    confirmPt = await cdp.eval(
      `(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], .cdk-overlay-pane, div')).filter(
          el => /Download project\\?/i.test(el.innerText || "") && /Cancel/i.test(el.innerText || "")
        );
        const scope = dialogs.length ? dialogs[dialogs.length - 1] : document;
        const btn = Array.from(scope.querySelectorAll("button")).find(b => /^Download$/i.test((b.innerText || "").trim()));
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !btn.disabled ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`,
      sessionId,
    );
    if (confirmPt) break;
    await sleep(300);
  }
  if (confirmPt) {
    await cdp.clickPoint(confirmPt.x, confirmPt.y, sessionId);
    console.error("[zip] Confirmed Download modal; waiting for .zip...");
  } else {
    console.error("[zip] No confirmation modal detected; waiting for .zip...");
  }

  let zipPath = null;
  let lastSize = -1;
  const zipDeadline = Date.now() + 120000;
  while (Date.now() < zipDeadline) {
    if (dlState.dlDone && fs.existsSync(dlState.dlDone)) {
      zipPath = dlState.dlDone;
      break;
    }
    if (dlState.dlCanceled) throw new Error("Chrome canceled Download project archive");
    const files = fs.readdirSync(tempDir).filter((f) => /\.zip$/i.test(f) && !f.endsWith(".crdownload") && !f.endsWith(".tmp"));
    if (files.length > 0) {
      const cand = path.join(tempDir, files[0]);
      const sz = fs.statSync(cand).size;
      if (sz > 10240 && sz === lastSize) {
        zipPath = cand;
        break;
      }
      lastSize = sz;
    }
    await sleep(500);
  }
  if (!zipPath) throw new Error("Timed out waiting for Download project .zip");

  const zipBytes = fs.statSync(zipPath).size;
  const extractDir = path.join(tempDir, "_extracted");
  extractZip(zipPath, extractDir);

  const extracted = collectFilesRec(extractDir)
    .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  console.error(`[extract] found ${extracted.length} image(s): ${extracted.map((f) => path.basename(f)).join(", ")}`);
  if (!extracted.length) throw new Error("No images found inside downloaded project zip");

  const mapped = matchExtractedToQueue(extracted, queue);
  const filesOut = [];
  for (const m of mapped) {
    const dest = path.join(outputDir, m.targetName);
    saveImageFile(m.src, dest);
    const meta = probeImage(dest);
    filesOut.push({ filename: m.targetName, output: dest, sourceInZip: m.base, ...meta });
  }

  return { zipBytes, extractedCount: extracted.length, files: filesOut };
}

function matchExtractedToQueue(extracted, queue) {
  const byStem = new Map(queue.map((q) => [path.parse(q.filename).name.toLowerCase(), q.filename]));
  if (extracted.some((f) => byStem.has(path.parse(f).name.toLowerCase()))) {
    return extracted.map((src) => {
      const base = path.basename(src);
      const stem = path.parse(src).name.toLowerCase();
      return { src, base, targetName: byStem.get(stem) || base };
    });
  }
  if (extracted.length !== queue.length) {
    return extracted.map((src) => ({ src, base: path.basename(src), targetName: path.basename(src) }));
  }

  const stop = new Set(["and", "the", "of", "on", "in", "a", "an", "over", "with", "to", "into", "for", "above", "below", "from", "by"]);
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter((w) => w.length >= 2 && !stop.has(w));
  const pairs = [];
  for (let zi = 0; zi < extracted.length; zi++) {
    const cleanZip = path.basename(extracted[zi]).replace(/_[0-9a-f]{6,10}\.[^.]+$/i, "").replace(/\.[^.]+$/, "");
    const zTokens = norm(cleanZip).filter((w) => w.length >= 3);
    for (let qi = 0; qi < queue.length; qi++) {
      const headWords = norm(queue[qi].desc.split(/[:.—]/)[0]);
      const allWords = norm(queue[qi].desc);
      let pts = 0;
      for (const z of zTokens) {
        if (headWords.some((w) => w === z || w.startsWith(z) || z.startsWith(w))) pts += 4;
        else if (allWords.some((w) => w === z || (z.length >= 4 && w.startsWith(z)))) pts += 1;
      }
      pairs.push({ zi, qi, pts });
    }
  }
  pairs.sort((a, b) => b.pts - a.pts);
  const usedZ = new Set();
  const usedQ = new Set();
  const out = [];
  for (const p of pairs) {
    if (usedZ.has(p.zi) || usedQ.has(p.qi)) continue;
    usedZ.add(p.zi);
    usedQ.add(p.qi);
    out.push({ src: extracted[p.zi], base: path.basename(extracted[p.zi]), targetName: queue[p.qi].filename });
  }
  return out.sort((a, b) => a.targetName.localeCompare(b.targetName, undefined, { numeric: true }));
}

async function runSelfCheck() {
  const chrome = findChrome();
  const ffprobe = spawnSync("ffprobe", ["-version"], { encoding: "utf8" });
  const ffmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  const sample = parseBatchPrompts("/batch\n\nClay style. 16:9.\n\n1. a-1.png — Rogue wave swallowing cargo ship\n2. b-2.png — Bermuda Triangle clay map\n");
  const mapped = matchExtractedToQueue(["Bermuda_Triangle_clay_map_1234abcd.png", "Rogue_wave_cargo_ship_5678ef01.png"], sample.items);
  if (!chrome) throw new Error(chromeNotFoundMessage());
  if (ffprobe.status !== 0 || ffmpeg.status !== 0) throw new Error("ffmpeg/ffprobe missing on PATH");
  if (
    sample.items.length !== 2 ||
    sample.items[0].filename !== "a-1.png" ||
    sample.detectedAspect !== "16:9" ||
    !sample.items[0].prompt.includes("Clay style.") ||
    mapped[0].targetName !== "a-1.png" ||
    !mapped[0].base.startsWith("Rogue_wave")
  ) {
    throw new Error("Batch prompt parser / zip matcher assertion failed");
  }
  console.log(JSON.stringify({ ok: true, selfCheck: true, chrome, node: process.version }));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfCheck) {
    await runSelfCheck();
    return;
  }
  if (!opts.input) throw new Error("--input <prompts.md> is required");
  const inputPath = path.resolve(opts.input);
  if (!fs.existsSync(inputPath)) throw new Error(`Input file not found: ${inputPath}`);

  const parsed = parseBatchPrompts(fs.readFileSync(inputPath, "utf8"));
  const aspect = opts.aspect || parsed.detectedAspect;
  let queue = parsed.items;
  if (opts.only) queue = queue.filter((it) => opts.only.has(it.index));
  if (opts.limit > 0) queue = queue.slice(0, opts.limit);

  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          aspect,
          downloadTier: opts.downloadTier,
          globalPrefix: parsed.globalPrefix,
          count: queue.length,
          items: queue.map((it) => ({
            index: it.index,
            filename: it.filename,
            promptLength: it.prompt.length,
            preview: it.desc.slice(0, 80),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  const outputDir = path.resolve(opts.outputDir || path.join(path.dirname(inputPath), "raw_assets"));
  const chromePath = findChrome();
  if (!chromePath) throw new Error(chromeNotFoundMessage());

  const { ver, launched } = await ensureChrome(chromePath, opts.port, opts.profile);
  const cdp = new CdpClient(ver.webSocketDebuggerUrl);
  await cdp.ready;

  const entryUrl = opts.projectUrl || FLOW_URL;
  const { targetId } = await cdp.send("Target.createTarget", { url: entryUrl });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const infoRes = await cdp.send("Target.getTargetInfo", { targetId }).catch(() => ({}));
  const browserContextId = infoRes?.targetInfo?.browserContextId || undefined;
  await cdp.send("Target.activateTarget", { targetId }).catch(() => {});

  let changedDownloadBehavior = false;
  const tempDir = path.resolve(path.join(outputDir, ".flow_dl_tmp"));
  try {
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("DOM.enable", {}, sessionId);
    await cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});

    await waitForFlowReady(cdp, sessionId, opts.loginTimeout);
    await clickMatching(cdp, sessionId, "button", "^No thanks$");
    await clickSelector(cdp, sessionId, 'button[aria-label="Dismiss banner"]');
    await sleep(400);

    let projectUrl = opts.projectUrl;
    if (!projectUrl) {
      const autoName = opts.projectName || path.basename(path.dirname(inputPath));
      projectUrl = await createNewProject(cdp, sessionId, autoName);
      console.error(`[project] Created ${projectUrl}`);
    }

    fs.mkdirSync(tempDir, { recursive: true });
    const dlState = { dlDone: null, dlCanceled: false };
    cdp.on("Browser.downloadProgress", (ev) => {
      if (ev.state === "completed" && ev.filePath) dlState.dlDone = ev.filePath;
      if (ev.state === "canceled") dlState.dlCanceled = true;
    });

    const dlParams = { behavior: "allow", downloadPath: tempDir, eventsEnabled: true };
    if (browserContextId) {
      try {
        await cdp.send("Browser.setDownloadBehavior", { ...dlParams, browserContextId });
      } catch {
        await cdp.send("Browser.setDownloadBehavior", dlParams);
      }
    } else {
      await cdp.send("Browser.setDownloadBehavior", dlParams);
    }
    changedDownloadBehavior = true;

    if (opts.downloadOnly || opts.agentBatch) {
      if (opts.downloadOnly) await sleep(2000);
      const batchRes = opts.downloadOnly
        ? await downloadProjectZipAndExtract(cdp, sessionId, queue, outputDir, tempDir, dlState)
        : await runAgentBatchAndDownloadZip(cdp, sessionId, parsed, queue, outputDir, tempDir, dlState);
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "agent-batch-zip",
            projectUrl,
            outputDir,
            zipBytes: batchRes.zipBytes,
            totalExpected: queue.length,
            extractedCount: batchRes.extractedCount,
            files: batchRes.files,
          },
          null,
          2,
        ),
      );
      return;
    }

    await ensureManualImageSettings(cdp, sessionId, opts, aspect);

    const results = [];
    let skipped = 0;
    let failed = 0;

    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      const destPath = path.join(outputDir, item.filename);
      if (opts.skipExisting && fs.existsSync(destPath) && fs.statSync(destPath).size > 5120) {
        skipped++;
        console.error(`[${i + 1}/${queue.length}] SKIP ${item.filename} (exists)`);
        results.push({ filename: item.filename, status: "skipped", output: destPath });
        continue;
      }
      try {
        const info = await generateAndDownloadOne(cdp, sessionId, item, destPath, tempDir, opts.downloadTier, dlState);
        console.error(`[${i + 1}/${queue.length}] OK ${info.filename} (${info.width}x${info.height}, ${info.bytes} bytes)`);
        results.push({ status: "ok", ...info });
      } catch (err) {
        failed++;
        console.error(`[${i + 1}/${queue.length}] FAIL ${item.filename}: ${err.message}`);
        results.push({ filename: item.filename, status: "failed", error: err.message });
      }
    }

    console.log(
      JSON.stringify(
        {
          ok: failed === 0,
          projectUrl,
          outputDir,
          total: queue.length,
          succeeded: results.filter((r) => r.status === "ok").length,
          skipped,
          failed,
          results,
        },
        null,
        2,
      ),
    );
    if (failed > 0) process.exitCode = 1;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (changedDownloadBehavior) {
      const resetParams = { behavior: "default" };
      if (browserContextId) resetParams.browserContextId = browserContextId;
      await cdp.send("Browser.setDownloadBehavior", resetParams).catch(() => {});
    }
    if (!opts.keepOpen) {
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
