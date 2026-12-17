# aistudio — Google AI Studio TTS & Google Flow batch images

A Qoder / Gemini CLI **skill** that drives a real Chrome browser over CDP to automate two Google tools that have no public API for this:

| Mode | Target | Produces |
| --- | --- | --- |
| **TTS voiceover** | [AI Studio → Generate speech](https://aistudio.google.com/generate-speech) | `vo.wav` (verified with `ffprobe`) |
| **Batch images** | [Google Flow](https://flow.google.com/) `/batch` | `raw_assets/` at *Original size* (project `.zip` auto-extracted and filename-matched) |

Both modes share one persistently signed-in Chrome profile, so you log in **once** and every later run is silent — no permission popups, no re-auth.

Zero npm dependencies: Node built-ins only.

---

## ⚠️ Read this before you share anything

`chrome-profile/` holds a **live signed-in Google session**: cookies, device-bound sessions, saved login data, browsing history, and `Local State` — which contains the `os_crypt` key that decrypts them.

**Anyone who gets that folder can access your Google account without your password.**

It is listed in `.gitignore`. Keep it that way. Never commit it, never put it in a `.zip`, never paste it into a bug report. If it ever leaks, delete the folder and change your Google password from another device.

---

## Requirements

| Requirement | Notes |
| --- | --- |
| Node.js **18+** | Needs built-in `fetch`. |
| Google Chrome or Chromium | Auto-detected on Windows / macOS / Linux. Override with `CHROME_PATH`. |
| **`ffmpeg` + `ffprobe`** on PATH | Mandatory — used for audio conversion and media verification. |
| A zip extractor | Windows: `Expand-Archive` (built in) → `tar`. macOS: `ditto` → `unzip` → `tar`. Linux: `unzip` → `tar`. |

Install the media tools:

```bash
# Windows (winget)
winget install Gyan.FFmpeg

# macOS
brew install ffmpeg

# Debian / Ubuntu
sudo apt install ffmpeg unzip
```

## Install

Drop the `aistudio` folder into your skills directory:

```
~/.qoder/skills/aistudio/          # Qoder
~/.gemini/config/skills/aistudio/  # Gemini CLI
```

Then confirm the environment resolves:

```bash
node scripts/aistudio_tts.mjs --self-check
node scripts/flow_batch_image.mjs --self-check
```

Each prints `{"ok":true, "chrome":"...", "node":"..."}`, or throws naming the exact missing piece. The Flow self-check also asserts the `/batch` prompt parser and the zip→filename matcher against a built-in sample.

## First run: signing in

The first run opens Chrome and prints `LOGIN_REQUIRED`, then waits up to **300 s**. Sign in to your Google account in that window. The session is saved to `chrome-profile/` and reused automatically afterwards.

## Usage

### TTS voiceover

```bash
node scripts/aistudio_tts.mjs \
  --input  project/naskah.md \
  --output project/vo.wav \
  --voice  Enzo
```

Defaults: model `Gemini 3.8 Flash TTS`, voice `Enzo`. Inline `<short pause>`, `<long pause>` and `<breath>` tags in the script are preserved.

Useful flags: `--model`, `--style "Narration"`, `--attach-main` (reuse your already-open Chrome instead of the dedicated profile), `--port`, `--profile`, `--keep-open`, `--login-timeout <sec>`, `--no-wait-login`.

### Batch images

Preview how the prompt file will be parsed — no browser is launched:

```bash
node scripts/flow_batch_image.mjs --dry-run --input project/visual-prompts.md
```

Then generate for real:

```bash
node scripts/flow_batch_image.mjs \
  --input      project/visual-prompts.md \
  --output-dir project/raw_assets
```

Input format — a `/batch` block with a shared style prefix and numbered `filename — description` lines:

```markdown
/batch

Clay style. 16:9.

1. a-1.png — Rogue wave swallowing cargo ship
2. b-2.png — Bermuda Triangle clay map
```

Useful flags: `--limit <N>`, `--only 1,3,5`, `--aspect 9:16`, `--model`, `--download-tier original`, `--project-url`, `--project-name`, `--download-only`, `--manual` (one image at a time), `--no-skip-existing`, `--keep-open`.

## Configuration

| Setting | Default | Override |
| --- | --- | --- |
| Chrome profile dir | `<skill-dir>/chrome-profile` | `AISTUDIO_PROFILE` env, or `--profile <dir>` |
| CDP port | `9238` | `--port <n>` |
| Chrome binary | auto-detected per OS | `CHROME_PATH` env |

The profile path defaults to a folder **next to the script**, so the skill works from any install location and any OS user account with no edits.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `ffprobe not available on PATH` | Install ffmpeg (see above) and open a new terminal. |
| `Google Chrome not found on <platform>` | Chrome is in a non-standard location — set `CHROME_PATH`. The error lists every path that was searched. |
| `Chrome did not expose CDP on port 9238 within 15s` | Another Chrome is already using that port, or a stale process holds the profile. Close Chrome and retry, or pass `--port 9239`. |
| `LOGIN_REQUIRED` never clears | Sign in inside the opened Chrome window within the timeout. To restart cleanly: close Chrome, delete `chrome-profile/`, re-run. |
| `Failed to extract ...zip` | No zip extractor available. Install `unzip` (Linux) or check that `tar`/PowerShell is present. |
| Both modes fail at once | Never run the two scripts **concurrently** — Chrome allows only one process per `--user-data-dir`. Run them sequentially, or give each its own `--profile`. |

Because this drives Google's web UI, a Flow or AI Studio redesign can break a selector. Re-run `--self-check` first: if that passes, the failure is in the page interaction, not your environment.

## Layout

```
aistudio/
├── SKILL.md                      # skill trigger + agent-facing instructions
├── README.md
├── LICENSE
├── .gitignore                    # keeps chrome-profile/ out of git
├── scripts/
│   ├── chrome_env.mjs            # shared OS detection: Chrome, profile, launch, unzip
│   ├── aistudio_tts.mjs          # Mode 1 — TTS voiceover
│   └── flow_batch_image.mjs      # Mode 2 — Flow /batch images
└── chrome-profile/               # git-ignored, created at runtime — DO NOT SHARE
```

## License

MIT — see [LICENSE](LICENSE).
