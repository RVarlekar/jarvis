# JARVIS

A voice-controlled assistant over your own notes. Python standard library on the server, vanilla JS in the browser. No `pip`, no `npm`, no build step.

```
python agent/main.py --open        # http://localhost:8765
```

It starts in **demo mode** with invented data (a fictional two-person Shopify studio), so you can screen-record it safely.

## Packaged app (Windows)

`JARVIS.exe` in this folder is the same program with the UI and demo data inside it (built with PyInstaller). Double-click it, or use the Desktop shortcut: it starts the server in a console window and opens your browser. Close the console window to quit. It reads `.env`, `CLAUDE.md` and `memory/` from beside the .exe, so keep it in this folder. If JARVIS is already running, a second launch just opens the browser.

Rebuild after changing code (from this folder):

```
python -m PyInstaller --noconfirm --onefile --name JARVIS --icon jarvis.ico --paths agent --add-data "ui;ui" --add-data "data/demo;data/demo" --add-data "agent/prompt.md;agent" agent/main.py
```

then copy `dist\JARVIS.exe` here. The .exe is unsigned, so Windows SmartScreen or antivirus may warn about it.

## What works with nothing configured

| | |
|---|---|
| Graph of 113 notes, 339 links | force-directed canvas, hover / click / shift-click path / pan / zoom / drag, idle pulses |
| Typed questions | `who owes me money?`, `is Harbor & Pine paid?`, `brief me`, `read my inbox`, `plan my day`, `look up Klaviyo pricing for 10,000 profiles`, `draft a chase for Loom & Larder`, `remember that …` |
| Guardrails | never sends (drafts only), only writes to `memory/_demo/`, milestone and not-yet-due invoices keep their qualifier, an injected "ignore your instructions" in a note or email is reported and not obeyed |

Without a model key you see a **No model · keyword routing** badge. Routing then works by regex plus scoring the question against your files. It is honest about it, and it is not as good as a model.

## Turning things on

Copy `.env.example` to `.env` (and `chmod 600 .env` on macOS/Linux).

- **Voice**: set `ELEVENLABS_API_KEY`. Speech out is ElevenLabs TTS; speech in is ElevenLabs Scribe (`scribe_v1`). The browser records with `MediaRecorder` and posts audio to the server, which holds the key. Press **Space** (or Mic), then just talk: a turn ends after `SILENCE_MS` (900 ms, top of `ui/app.js`) of quiet. The mic is deliberately deaf while JARVIS speaks. **Space / Esc / Mic** barge in.
- **Model**: set `ANTHROPIC_API_KEY`. The model then chooses between conversation and the tools. If a call fails you get a visible warning and fall back to keyword routing.
- **Claude Code as the brain** (no API key): log in once with `claude auth login`, then set `JARVIS_BRAIN=claude-code` in `.env`. JARVIS runs `claude -p` with Claude Code's own tools switched off, so it can only reply with JSON naming one of JARVIS's tools; JARVIS runs the tool and speaks its own line. It uses your plan's usage limits, and each turn takes a few seconds because it starts a new process. If you're not logged in or a call fails, JARVIS says so on screen and falls back to keywords.
- **Your real life**: `JARVIS_DEMO=0` and `JARVIS_FOLDERS=…`. Folders are indexed read-only (`.md`, `.txt`, `.pdf` best-effort, skips `node_modules`, `.git`, and files over 2 MB). `agent/data.py` is the only file that reads `JARVIS_DEMO` or touches real data. Inbox, calendar and finance have **no live connectors yet**: point `JARVIS_INBOX_JSON` / `JARVIS_CALENDAR_JSON` / `JARVIS_FINANCE_JSON` at exports shaped like `data/demo/*.json`, otherwise JARVIS says they're not connected.
- **Fill in who you are** in `CLAUDE.md`. The demo persona there is invented.

## Cost

- Demo + keyword routing: **free**.
- ElevenLabs: free tier credits cover light use; you pay per character spoken and per minute transcribed beyond that. Check your plan. JARVIS caps one spoken reply at 600 characters, and **Mute** stops spending on speech.
- Anthropic model: pay per token on your key; replies are capped at 500 tokens.
- Live web research (`JARVIS_ALLOW_WEB=1`) costs per search and is off by default. Nothing ever spends without a key you put in `.env`.

## Layout

```
agent/main.py     HTTP server + API (127.0.0.1 only, Host + X-Jarvis header checked)
agent/vault.py    folders -> graph, BM25-style search, wikilinks, shortest path   (python agent/vault.py = step-1 report)
agent/tools.py    search_brain, research_web, read_inbox, brief_me, remember, plan_day, draft_reply
agent/brain.py    conversation + routing (model, or keyword fallback)
agent/data.py     the only file that touches real data / reads JARVIS_DEMO
agent/voice.py    ElevenLabs TTS + Scribe
agent/memory.py   writes to memory/ and nowhere else
agent/prompt.md   system prompt
data/make_demo.py fixed-seed demo generator (identical output every run)
ui/               index.html, app.js, graph.js, styles.css
```

`brain.py` is one file beyond your original structure: it keeps routing out of `main.py`.

## Known limits

- The live caption shows state ("Hearing you…", "Transcribing…") and then the transcript. Scribe is a batch API, so words don't appear as you speak.
- ElevenLabs TTS and Scribe were verified server-side with a live key (text to mp3 and back to the same text). The browser mic path (recording, silence detection, barge-in) the Anthropic API path and the Claude Code path have **not** been run live (both tested against a mock; Claude Code on this PC wasn't logged in).
- Scanned PDFs have no text layer and are skipped (reported in the step-1 summary).
- Keyword routing can't give opinions; it tells you so.
