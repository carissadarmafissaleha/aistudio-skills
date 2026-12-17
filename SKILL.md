---
name: aistudio
description: >-
  Generate TTS voiceover audio in Google AI Studio Playground
  (https://aistudio.google.com/generate-speech, Gemini 3.8 Flash TTS, default
  voice: Enzo, preserving <short pause>, <long pause>, and <breath> tags) and
  batch-generate/download original-size images in Google Flow
  (https://flow.google.com/, New project + Flow Agent /batch + Download project
  zip extract) via a shared external Chrome over CDP (chrome-profile, port 9238,
  zero popups). Works on Windows, macOS and Linux. Use whenever the user asks to
  generate TTS/VO via AI Studio or batch-generate images from visual-prompts.md
  / batch_image_prompts.md.
---

# Google AI Studio & Flow Media Generator (`aistudio`)

Unified skill for automated voiceover TTS (`vo.wav`) and Google Flow `/batch` image generation (`Original size`) using one shared, persistently signed-in external Chrome profile (CDP port `9238`, zero permission popups).

## Requirements

| Requirement | Notes |
| --- | --- |
| Node.js 18+ | Uses built-in `fetch` and `node:` modules only. **No npm install needed** — zero dependencies. |
| Google Chrome (or Chromium) | Auto-detected per OS. Override with `CHROME_PATH=/path/to/chrome`. |
| `ffmpeg` + `ffprobe` on PATH | **Mandatory.** Both scripts abort if missing (audio conversion + dimension/duration verification). |
| Zip extractor | Windows: PowerShell `Expand-Archive` (built in), `tar` fallback. macOS: `ditto`, `unzip`, `tar`. Linux: `unzip` or `tar`. |

Verify everything at once (launches no browser):

```bash
node scripts/aistudio_tts.mjs --self-check
node scripts/flow_batch_image.mjs --self-check
```

Both print `{"ok":true,...}` with the detected Chrome path, or throw with the exact missing piece.

## Paths & configuration

All paths below are relative to this skill's directory (`SKILL.md`'s folder). Invoke the scripts with their absolute path as installed on your machine.

| Setting | Default | Override |
| --- | --- | --- |
| Chrome profile | `<skill-dir>/chrome-profile` | `AISTUDIO_PROFILE` env or `--profile <dir>` |
| CDP port | `9238` | `--port <n>` |
| Chrome binary | auto-detected per OS | `CHROME_PATH` env |

> **Security:** `chrome-profile/` contains a live signed-in Google session (cookies, login data, and the `os_crypt` key in `Local State`). It is git-ignored — never commit, zip, or share it. Anyone with that folder can access the account without a password.

## All-in-One Mode (Default for `/aistudio <slug>`)

When invoked on a project folder `<slug>` without limiting to TTS-only or image-only, automatically run sequentially (never concurrently on the same `chrome-profile`):
1. If `<slug>/naskah.md` exists -> run Mode 1 (`scripts/aistudio_tts.mjs`) to produce `<slug>/vo.wav` (`Enzo`).
2. If `<slug>/visual-prompts.md` or `<slug>/batch_image_prompts.md` exists -> run Mode 2 (`scripts/flow_batch_image.mjs`) to produce `<slug>/raw_assets` (`New project` + `Flow agent` `/batch` + `Download project` zip extract).
- If the user asks only for TTS or only for images, run just that mode.

## Mode 1: TTS Voiceover (`scripts/aistudio_tts.mjs`)

- **Defaults**: `https://aistudio.google.com/generate-speech`, `Gemini 3.8 Flash TTS`, voice **`Enzo`**, preserves inline tags (`<short pause>`, `<long pause>`, `<breath>`), saves `<slug>/vo.wav`, verifies via `ffprobe`.

```bash
node <skill-dir>/scripts/aistudio_tts.mjs \
  --input "<slug>/naskah.md" \
  --output "<slug>/vo.wav" \
  --voice Enzo
```

PowerShell equivalent (use a backtick instead of a backslash for line continuation):

```powershell
node "<skill-dir>\scripts\aistudio_tts.mjs" `
  --input "<slug>\naskah.md" `
  --output "<slug>\vo.wav" `
  --voice Enzo
```

Optional flags: `--model "Gemini 3.8 Flash TTS"`, `--style "Narration"`, `--attach-main`, `--port 9238`, `--profile <dir>`, `--keep-open`, `--no-wait-login`, `--login-timeout <sec>`.

## Mode 2: Batch Image Generation (`scripts/flow_batch_image.mjs`)

- **Defaults**: Creates a **New project** on `https://flow.google.com/`, turns **Flow Agent ON**, pastes the full `/batch` prompt block in one shot, waits for all images, clicks **`Download project`** (`.zip`), auto-extracts & keyword-matches filenames (`Original size`), and verifies dimensions via `ffprobe`.

Preview parsed prompts (no browser launched):

```bash
node <skill-dir>/scripts/flow_batch_image.mjs \
  --dry-run --input "<slug>/visual-prompts.md"
```

Run live `/batch` generation + `.zip` extract:

```bash
node <skill-dir>/scripts/flow_batch_image.mjs \
  --input "<slug>/visual-prompts.md" \
  --output-dir "<slug>/raw_assets"
```

Optional flags: `--limit <N>`, `--only 1,3,5`, `--project-url "<url>"`, `--project-name "<name>"`, `--download-only`, `--manual` (1-by-1 mode), `--aspect 9:16`, `--model "Nano Banana 3"`, `--download-tier original`, `--profile <dir>`, `--no-skip-existing`, `--keep-open`.

## Shared Profile & Login

- Both scripts share one profile directory (default `<skill-dir>/chrome-profile`, port `9238`) so a single sign-in serves TTS and Flow. Never run both scripts concurrently against it — Chrome allows only one process per `--user-data-dir`.
- If not yet signed in, the script pauses up to `300s` (`LOGIN_REQUIRED`) so you sign in once in the opened Chrome window; cookies then persist across future runs.
- To start over, close Chrome and delete the profile directory, then re-run and sign in again.
