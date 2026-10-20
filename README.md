# AI Coding Studio

A local-first, privacy-preserving AI coding environment inspired by Cursor and Kiro. It runs entirely on your machine using **Ollama** (`qwen2.5-coder`) — no cloud APIs, no API keys, no data leaving your computer. Open any local project, chat about your code, and let an approval-gated agent propose, apply, verify, and roll back real multi-step edits.

> Status: active developer prototype. Every AI edit is human-approved and every change is reversible.

## Features

### Workspace & editor
- Open any local project folder or single file via a native OS picker (C:, D:, E:, …)
- Full file operations: open, create, edit, save, rename, delete — all strictly sandboxed to the selected folder
- Monaco editor with syntax highlighting, multi-tab editing, and dirty-state tracking
- Recursive Explorer tree for the selected project

### AI (local Ollama only)
- **Ask** and **Audit** chat modes streamed from a local model
- Project-aware context: the model receives the project file listing and the selected file
- Persistent **project instructions** (`.studio/instructions.md`) injected as conventions into chat and agent edits

### Autonomous agent (approval-gated)
- Plan → inspect → propose → **approve (type `APPLY`)** → apply → verify (tests) → auto-rollback on failure
- Relevance-scored file targeting across the whole project
- Bounded retry: on failed verification, generates a new human-approved proposal informed by the failure output (max 3 attempts)
- Cryptographic proposal hashing, stale-file detection, and protected-file guards

### Project intelligence
- Project-wide text search and scoped search/replace (preview before apply)
- Lightweight symbol index (functions, classes, methods; JS/TS/Python and more)

### Safety
- All paths canonicalized and confined to the active workspace; symlink/junction escapes rejected
- Secret-bearing paths (`.env`, `.ssh`, `.aws`, …) ignored
- Script execution limited to an allowlist (`test`, `build`, `lint`, `check`, `typecheck`)

## Requirements

- Node.js 22+
- [Ollama](https://ollama.com) with the `qwen2.5-coder:1.5b` model (optimized for 8 GB RAM)
- Windows, macOS, or Linux

## Ollama setup

```bash
# 1. Install Ollama from https://ollama.com

# 2. (Optional) store models on a specific drive
#    Windows (PowerShell):
setx OLLAMA_MODELS "E:\Ollama\models"

# 3. Pull the model
ollama pull qwen2.5-coder:1.5b

# 4. Ollama serves on http://127.0.0.1:11434 by default
```

The app talks to Ollama at `http://127.0.0.1:11434`. Override with `OLLAMA_HOST` / `OLLAMA_MODEL` if needed.

## Installation & run

```bash
npm install

# Terminal 1 — backend API (http://127.0.0.1:4174)
npm run gui:api

# Terminal 2 — frontend (http://127.0.0.1:5173)
npm run gui
```

Open `http://127.0.0.1:5173`. Use **Open Folder** to select any local project.

## Testing & build

```bash
npm test        # Node test runner (unit + security + API)
npm run build   # Vite production bundle
```

## Architecture

```
src/
  gui-server.mjs          HTTP API: files, git, search, symbols, chat, agent, workspace
  ai-providers.mjs        Ollama (local), Mock, OpenAI providers; streaming + proposals
  workspace-state.mjs     Active workspace root + native folder/file picker
  project-intel.mjs       Project search, search/replace, symbol index
  project-instructions.mjs Persistent per-project instructions (.studio/instructions.md)
  agent/                  Orchestrator, state machine, patch service, verification, audit log
  ui/                     React + Monaco single-page interface
test/                     Unit, security, and API tests
```

## Known limitations

- Requires a local Ollama install and a pulled model; quality depends on the model size (1.5B is lightweight for 8 GB RAM).
- Agent edits target one file per proposal; large multi-file refactors are applied as sequential approved steps.
- No cloud sync, remote execution, or git push from the UI.
- MCP and custom-agent configuration are not yet exposed in the UI.
- Not an enterprise OS-level sandbox; review proposed diffs before approving.

## License

Private prototype. All rights reserved by the author.
