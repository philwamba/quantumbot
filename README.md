# ⚛️ QuantumBot

QuantumBot is a secure coding control plane for running external coding executors through governed workflows.

QuantumBot does not implement code changes itself. It receives instructions from a transport layer, prepares isolated execution context, runs the selected worker CLI, enforces policy, captures artifacts, and reports summaries.

Natural-language transport handling is heuristic and local-first (rule-based intent mapping) to avoid extra model token burn for control messages.

## Boundaries

- QuantumBot never edits project source files directly.
- Only worker CLIs are allowed to perform code edits or run build/test/lint commands.
- QuantumBot does not plan implementation or run autonomous coding loops.
- QuantumBot scope is coding workflows only.

## Architecture

- `apps/bot`: current transport adapter (Telegram) and CLI (`quantumbot start`, `quantumbot onboard`)
- `packages/core`: strict domain contracts (`WorkerRunPlan`, `WorkerResult`, job lifecycle)
- `packages/runner`: job/session execution supervisor, git branch/worktree orchestration
- `packages/workers/claude-code`: Claude Code worker adapter
- `packages/workers/codex`: Codex worker adapter
- `packages/search`: ripgrep context pack generator (JSON + Markdown)
- `packages/storage`: SQLite persistence for jobs, sessions, audit trail
- `packages/security`: policy checks and output redaction
- `packages/installer`: daemon install helpers + templates
- `bin/quantumbot`: global CLI shim

## Integration Model

- Transport adapters receive user requests and map them to QuantumBot actions.
- Worker adapters execute external coding engines through a strict interface.
- Current transport: Telegram (`apps/bot`).
- Current workers: Claude Code CLI and Codex CLI.
- Additional transports/workers can be added by implementing package-level adapters; QuantumBot core behavior remains unchanged.

## Job Lifecycle

`created -> queued -> running -> success | failed | needs_review`

Each job stores:

- id
- repo
- branch name
- worktree path
- worker type
- prompt text
- policy profile
- artifact paths
- timestamps
- full audit events

## Telegram Commands (Current Transport)

- `/start`
- `/help`
- `/use claude`
- `/use codex`
- `/repo set <path>`
- `/repo clone <url>`
- `/task <text>`
- `/run`
- `/status [job_id]`
- `/diff <job_id>`
- `/logs <job_id>`
- `/approve <job_id> <action>`
- `/cancel <job_id>`

All command payloads are validated and audit-logged.

## Security Model

Default policy:

- branch-based workflow with configurable `executionMode` setting (default: `inplace`):
  - `inplace`: creates a task branch in the repository and works directly in it (default)
  - `isolated`: creates a task branch + dedicated `.quantumbot-worktrees/...` worktree
- no auto-merge
- command allowlist enforced
- network disabled by default in policy profile
- dependency installs blocked unless explicitly allowed
- hard execution timeout (`maxRuntimeSeconds`)
- max one retry on test failure (`maxRetryOnTestFailure = 1`)
- secret redaction for stdout/stderr
- forbidden path checks (`.env`, `.ssh`, private keys, credential patterns)
- policy violations move job to `needs_review`; no auto-continue

## Installation

### macOS / Linux / WSL

```bash
curl -fsSL https://quantumbot.com/install.sh | bash
```

### Windows (PowerShell)

```powershell
iwr -useb https://quantumbot.com/install.ps1 | iex
```

### pnpm global install

```bash
pnpm add -g quantumbot
quantumbot help
```

## Onboarding Wizard

```bash
quantumbot onboard
quantumbot onboard --install-daemon
```

Wizard configures:

- Telegram bot token
- detection of `claude` CLI
- detection of `codex` CLI
- workspace directory
- command allowlist
- job mode vs session mode
- execution mode (`inplace` or `isolated`)
- config file at `~/.quantumbot/config.json`
- optional daemon install

Wizard preflight highlights required dependencies and checks login state for worker CLIs:

- `codex` installed and authenticated (`codex auth login`)
- `claude` installed and authenticated (`claude setup-token` or `claude auth login`)
- if login is missing, onboarding warns and asks whether to continue

## Background Daemon

- Linux: systemd user service (`~/.config/systemd/user/quantumbot.service`)
- macOS: launchd agent (`~/Library/LaunchAgents/com.quantumbot.agent.plist`)
- Windows: documented only for MVP (manual service wrapper)

Install from wizard:

```bash
quantumbot onboard --install-daemon
```

Manual Linux commands:

```bash
systemctl --user daemon-reload
systemctl --user enable --now quantumbot.service
systemctl --user status quantumbot.service
```

Manual macOS commands:

```bash
launchctl unload ~/Library/LaunchAgents/com.quantumbot.agent.plist || true
launchctl load ~/Library/LaunchAgents/com.quantumbot.agent.plist
launchctl list | rg quantumbot
```

## Local Development

```bash
pnpm install
pnpm run build
cp .env.example .env
quantumbot onboard
quantumbot start
```

## Docker

```bash
docker compose build
docker compose up -d
```

## Nightly Runner Example (GitHub Actions)

```yaml
name: quantumbot-nightly
on:
    schedule:
        - cron: '0 3 * * *'
    workflow_dispatch:

jobs:
    start:
        runs-on: ubuntu-latest
        steps:
            - uses: actions/checkout@v4
            - uses: actions/setup-node@v4
              with:
                  node-version: 20
            - run: pnpm install --frozen-lockfile
            - run: pnpm run build
            - run: node apps/bot/dist/cli.js start
              env:
                  TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
```

## Install & Run Commands

```bash
pnpm install
pnpm run build
pnpm add -g .
quantumbot onboard
quantumbot start
```

## Notes on Scope

- QuantumBot is transport-agnostic at the architecture level.
- QuantumBot is worker-agnostic at the execution interface level.
- The current repository implementation includes Telegram transport and Claude/Codex workers.
