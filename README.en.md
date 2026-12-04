<div align="center">

<img src="prototype/images/app_icon_white_card_1024.png" width="112" alt="Lcode" />

# Lcode

**A local-first AI coding workbench — pluggable kernel, fully replayable.**

One kernel and one dataset shared by the desktop app and the CLI. Every tool call, file write, and command execution is traceable, replayable, and auditable.

[![CI](https://github.com/JIAh-h/Lcode/actions/workflows/ci.yml/badge.svg)](https://github.com/JIAh-h/Lcode/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/tests-1133%20passing-brightgreen)]()
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6?logo=typescript&logoColor=white)]()
[![Electron](https://img.shields.io/badge/Electron-33-47848f?logo=electron&logoColor=white)]()
[![License](https://img.shields.io/badge/license-MIT-blue)]()

[中文](./README.md) · [Docs](./docs/README.md)

</div>

---

## Why Lcode

Most AI coding tools stop at "piping model output into a terminal". Lcode is built around the problems that actually matter in engineering:

- **Replayable** — Sessions use an append-only event log as the single source of truth; what the model sees is always derived from events. Compaction never deletes original facts, so any turn can be replayed precisely.
- **Auditable** — Every file write and command execution passes through permission presets, per-action approval, and an OS-level sandbox. Credentials are decrypted only in the main process.
- **Pluggable** — Built-in capabilities and third-party plugins share one assembler with dependency topo-sorting and graceful degradation for broken plugins.
- **Local-first** — Works with OpenAI-compatible, DeepSeek, Anthropic, Ollama, and self-hosted models. Your data never leaves the machine.

## Features

- **Desktop workbench** — Streaming Markdown, expandable execution steps, slash commands and attachments, context bar, edit-and-resend / branch from any turn / replay timeline, bilingual UI
- **Agent capabilities** — 25 built-in tools, three permission presets (Read-only / Workspace write / Full access), plan mode, async subagents, checkpoint rollback
- **Memory** — Index + shards for long-term memory; the model writes via a `remember` tool and only the index is injected. `AGENTS.md` instruction chains support nested discovery and per-chain budgets
- **Cross-session orchestration** — One session dispatches workers with explicit scope, done criteria, progress reporting, and parallel cancellation
- **Context engineering** — Stable prefix protects prompt caching, three-tier compaction (prune / spill / summarize), previewable and undoable
- **Extensions** — host / client plugins, MCP stdio client, skill import, and a self-verifying plugin loop in creative mode
- **Observability** — Diagnostic logs on disk; runaway turns are contained by repetition/stagnation signals rather than step caps

## Getting Started

Requirements: Node.js `^22.19 || >=24`, pnpm `9.12.0` (`corepack enable`).

```bash
git clone https://github.com/JIAh-h/Lcode.git
cd Lcode
pnpm install
pnpm dev:desktop        # Desktop app (Vite + Electron, HMR)
```

On first launch, go to **Settings → Models**, add a provider (base URL + API key + model), and start chatting.

Package for Windows:

```bash
pnpm package:desktop    # portable → out/lcode-win32-x64/
pnpm package:setup      # installer (NSIS)
```

The CLI shares the same kernel and data:

```bash
pnpm --filter @lcode/cli start -- run "fix failing tests" --cwd D:/repo
```

## Architecture

```
apps/desktop (Electron + React) · apps/cli     ← Front ends, replaceable
bundle/*                                        ← Default capability composition
agent-loop · tools · interaction · llm · …      ← Capability implementations
api/*                                           ← In-process interface contracts
session-persistence: JSONL canonical + SQLite   ← Data layer
```

100 packages grouped by capability, with dependencies flowing strictly downward. Five core invariants: JSONL is canonical, side effects must be controlled, replayable, capability seams, and credentials never reach the renderer.

See [`docs/05`](./docs/05-系统架构设计.md) and [`docs/20`](./docs/20-模块设计与接口清单.md) for the full design.

## Documentation

| Topic | Where |
|---|---|
| Product vision & requirements | [01](./docs/01-产品愿景与定位.md) · [03](./docs/03-PRD-需求规格说明.md) |
| Architecture & event log | [05](./docs/05-系统架构设计.md) · [06](./docs/06-会话事件日志与可重放设计.md) |
| Context engineering & compaction | [09](./docs/09-上下文工程与压缩策略.md) |
| Security, permissions & sandbox | [12](./docs/12-安全权限与沙箱模型.md) |
| Memory & retrieval | [28](./docs/28-记忆系统设计.md) · [29](./docs/29-跨会话检索设计.md) |
| Cross-session orchestration | [26](./docs/26-Super-agent跨会话编排设计.md) |
| Plugin system | [13](./docs/13-插件SDK与协议设计.md) · [30](./docs/30-统一插件加载器设计.md) |

All 30 design documents are indexed in [`docs/README.md`](./docs/README.md) (in Chinese).

## Development

```bash
pnpm typecheck && pnpm test        # Type check + full test suite
pnpm check:invariants && check:deps && check:docs   # Architecture & docs gates
```

Engineering conventions live in [`AGENTS.md`](./AGENTS.md). Issues and PRs are welcome — please make sure the gates above are green before submitting.

## Status

Core kernel, desktop experience, context engineering, memory system, cross-session orchestration, plugin system, and the native Windows sandbox are complete. macOS sandbox hardware verification, release channels, and collaboration audit are in progress. See [`docs/25`](./docs/25-后续开发任务清单.md) for details.

## License

[MIT](./LICENSE) © 2026 JIAh-h
