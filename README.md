# AI Coding Studio

[![CI](https://github.com/kulsoomkoonj/AI-Coding-Studio/actions/workflows/ci.yml/badge.svg)](https://github.com/kulsoomkoonj/AI-Coding-Studio/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/License-MIT-1F2937?style=flat-square)


A local-first coding environment with a human-approved agent loop. Open a local project, ask questions about the code, and review every proposed edit before it is written to disk.

The GUI defaults to [Ollama](https://ollama.com) (`qwen2.5-coder`). A mock provider covers offline demos and the test suite. An optional OpenAI Responses API provider is available when `OPENAI_API_KEY` is set. The separate CLI (`npm start`) uses the official `@openai/codex-sdk`.

> Developer prototype. Every GUI agent edit requires typed approval and can be rolled back.

## Features

### Workspace
- Open a local folder or file with the native OS picker
- Create, edit, save, rename, and delete files inside the selected workspace
- Monaco editor with syntax highlighting, tabs, and dirty-state tracking
- Recursive explorer tree

### Chat
- **Ask** and **Audit** modes with streamed responses
- Project file listing and the selected file are included as context
- Persistent project instructions in `.studio/instructions.md`

### Approval-gated agent
- Plan, inspect, propose, approve (`APPLY`), apply, verify, and roll back on failure
- Relevance-scored file targeting across the project
- Up to three human-approved retries after a failed verification
- Proposal hashing, stale-file detection, and protected-file guards

### Project intelligence
- Project-wide search and scoped search/replace with preview
- Lightweight symbol index for JavaScript, TypeScript, Python, and similar languages

### Safety
- Paths are canonicalized and confined to the active workspace
- Secret-bearing paths such as `.env`, `.ssh`, and `.aws` are ignored
- Script execution is limited to `test`, `build`, `lint`, `check`, and `typecheck`

## Architecture

The GUI agent follows a strict state machine. File writes happen only after the operator types `APPLY`.

```mermaid
flowchart TD
  idle[Idle] --> plan[Plan]
  plan --> inspect[Inspect workspace]
  inspect --> propose[Generate proposal]
  propose --> await[Await approval]
  await -->|Reject or cancel| cancelled[Cancelled]
  await -->|Type APPLY| apply[Apply patch]
  apply --> verify[Run allowlisted tests]
  verify -->|Pass| completed[Completed]
  verify -->|Fail| rollback[Auto-rollback]
  rollback --> retry{Retries remaining?}
  retry -->|Yes| plan
  retry -->|No| failed[Failed]
```

```
src/
  gui-server.mjs            HTTP API for files, Git, search, chat, and the agent
  ai-providers.mjs          Ollama, Mock, and OpenAI providers
  cli.mjs                   Codex SDK command-line interface
  workspace-state.mjs       Active workspace root and native picker
  project-intel.mjs         Search, replace, and symbol index
  project-instructions.mjs  Per-project instructions (.studio/instructions.md)
  agent/                    Orchestrator, state machine, patches, verification, audit
  ui/                       React + Monaco interface
test/                       Unit, security, and API tests
```

## AI backends

| Surface | Backend | When it is used |
| --- | --- | --- |
| GUI chat and agent | Ollama (default) | Local model at `http://127.0.0.1:11434` |
| GUI chat and agent | Mock | Offline demos and automated tests |
| GUI chat | OpenAI Responses API | Optional; requires `OPENAI_API_KEY` |
| CLI (`npm start`) | `@openai/codex-sdk` | Interactive Codex session against a local Git repository |

The GUI talks to Ollama over HTTP and uses the in-process mock or OpenAI providers for the other modes. The CLI is a separate entry point: it starts a Codex thread with read-only or workspace-write sandboxing, and `/fix` still requires a clean feature branch plus typed `APPLY`.

Override the local model with `OLLAMA_HOST` and `OLLAMA_MODEL`. Override the cloud chat model with `OPENAI_MODEL`.

## Requirements

- Node.js 22+
- Git
- For GUI chat and agent edits: [Ollama](https://ollama.com) with `qwen2.5-coder:1.5b`
- For the CLI: a working Codex authentication setup (`@openai/codex-sdk` is installed with the project)

Windows, macOS, and Linux are supported.

## Setup

```bash
npm install
ollama pull qwen2.5-coder:1.5b
```

Ollama serves on `http://127.0.0.1:11434` by default.

Start the GUI:

```bash
# Terminal 1 — API on http://127.0.0.1:4174
npm run gui:api

# Terminal 2 — UI on http://127.0.0.1:5173
npm run gui
```

Open `http://127.0.0.1:5173` and use **Open Folder** to select a project.

Start the CLI against a Git repository root:

```bash
npm start -- --workspace /path/to/repo
```

## Testing

```bash
npm test        # Node test runner: unit, security, and API
npm run build   # Vite production bundle
```

Tests use the mock provider and run without Ollama or API keys.

## Limitations

- GUI model quality depends on the local Ollama model. The 1.5B default is sized for machines with about 8 GB RAM.
- Each agent proposal edits one file. Larger refactors are applied as sequential approved steps.
- The GUI does not sync to the cloud, run remote jobs, or push Git commits.
- MCP and custom-agent configuration are not yet exposed in the UI.
- Review proposed diffs before approving. The workspace sandbox is application-level.

## License

MIT © 2026 Kulsoom Koonj. See [LICENSE](LICENSE).
