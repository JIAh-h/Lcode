<div align="center">

<img src="prototype/images/app_icon_white_card_1024.png" width="112" alt="Lcode" />

# Lcode

**本地优先的 AI 编程工作台 —— 可插拔内核，全链路可重放。**

桌面端与 CLI 共用同一套内核与数据。每一次工具调用、文件写入与命令执行都可回溯、可重放、可审计。

[![CI](https://github.com/JIAh-h/Lcode/actions/workflows/ci.yml/badge.svg)](https://github.com/JIAh-h/Lcode/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/tests-1133%20passing-brightgreen)]()
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178c6?logo=typescript&logoColor=white)]()
[![Electron](https://img.shields.io/badge/Electron-33-47848f?logo=electron&logoColor=white)]()
[![License](https://img.shields.io/badge/license-MIT-blue)]()

[English](./README.en.md) · [文档](./docs/README.md)

</div>

---

## 为什么是 Lcode

大多数 AI 编程工具是“把输出塞进终端”。Lcode 关心的是工程上真正的问题：

- **可回放** —— 会话以追加式事件日志为唯一权威，模型可见的历史完全由事件派生。压缩不删除原始事实，任何一轮都能精确重放。
- **可审计** —— 文件写入与命令执行都要经过权限预设、逐次审批与 OS 级沙箱。凭据只在主进程解密。
- **可插拔** —— 内置能力与第三方插件走同一个装配器，依赖拓扑排序、坏插件降级不拖垮应用。
- **本地优先** —— 支持 OpenAI 兼容 / DeepSeek / Anthropic / Ollama 等供应商，也能接私有化部署。数据不出本机。

## 功能

- **桌面工作台** —— 流式 Markdown、执行过程可展开、斜杠命令与附件、上下文状态栏、编辑重发 / 从任意轮分支 / 回放时间轴、中英双语
- **Agent 能力** —— 25 个内置工具、三档权限预设（只读 / 工作区内修改 / 完全访问）、计划模式、异步子代理、检查点回滚
- **记忆** —— 索引 + 分片的长期记忆，模型经 `remember` 工具写入，注入的只是索引；`AGENTS.md` 指令链支持嵌套发现与预算裁剪
- **跨会话编排** —— 一个会话当调度者派发 worker，支持边界、完成判据、进度回传与并行取消
- **上下文工程** —— 稳定前缀保护提示词缓存，三级压缩（剪枝 / spill / 摘要），压缩可预览可撤销
- **扩展** —— host / client 插件、MCP stdio 客户端、技能导入，创造模式自带插件自验证闭环
- **可观测性** —— 诊断日志落盘；用「重复 / 停滞」而非步数上限来兜底失控轮次

## 快速开始

环境要求：Node.js `^22.19 || >=24`、pnpm `9.12.0`（`corepack enable`）。

```bash
git clone https://github.com/JIAh-h/Lcode.git
cd Lcode
pnpm install
pnpm dev:desktop        # 桌面端（Vite + Electron，热更新）
```

首次启动进入 **设置 → 模型** 添加供应商（接口地址 + API Key + 模型）即可开始对话。

打包 Windows 版本：

```bash
pnpm package:desktop    # portable → out/lcode-win32-x64/
pnpm package:setup      # 安装器（NSIS）
```

CLI 复用同一内核与数据：

```bash
pnpm --filter @lcode/cli start -- run "修复失败的测试" --cwd D:/repo
```

## 架构

```
apps/desktop (Electron + React) · apps/cli     ← 前端，可替换
bundle/*                                        ← 默认能力组合
agent-loop · tools · interaction · llm · …      ← 能力实现
api/*                                           ← 进程内接口契约
session-persistence: JSONL 权威 + SQLite 投影    ← 数据层
```

100 个包按能力分组，依赖方向只许向下。五条核心不变量：JSONL 是权威、副作用必须受控、可重放、能力接缝、凭据不进渲染进程。

完整设计见 [`docs/05`](./docs/05-系统架构设计.md) 与 [`docs/20`](./docs/20-模块设计与接口清单.md)。

## 文档

| 想了解 | 看这里 |
|---|---|
| 产品定位与需求 | [01](./docs/01-产品愿景与定位.md) · [03](./docs/03-PRD-需求规格说明.md) |
| 架构与事件日志 | [05](./docs/05-系统架构设计.md) · [06](./docs/06-会话事件日志与可重放设计.md) |
| 上下文工程与压缩 | [09](./docs/09-上下文工程与压缩策略.md) |
| 安全权限与沙箱 | [12](./docs/12-安全权限与沙箱模型.md) |
| 记忆与检索 | [28](./docs/28-记忆系统设计.md) · [29](./docs/29-跨会话检索设计.md) |
| 跨会话编排 | [26](./docs/26-Super-agent跨会话编排设计.md) |
| 插件体系 | [13](./docs/13-插件SDK与协议设计.md) · [30](./docs/30-统一插件加载器设计.md) · [36 插件平台与创造模式 2.0](./docs/36-插件平台与创造模式.md) |

全部 30 份设计文档见 [`docs/README.md`](./docs/README.md)。

## 开发

```bash
pnpm typecheck && pnpm test        # 类型检查 + 全量测试
pnpm check:invariants && check:deps && check:docs   # 架构与文档门禁
```

工程约定见 [`AGENTS.md`](./AGENTS.md)。欢迎提 Issue 与 PR——提交前请确保上述门禁全绿。

## 状态

核心内核、桌面体验、上下文工程、记忆系统、跨会话编排、插件体系与 Windows 原生沙箱已完成；macOS 沙箱真机验收、发布渠道与协作审计进行中。进度以 [`docs/25`](./docs/25-后续开发任务清单.md) 为准。

## 许可证

[MIT](./LICENSE) © 2026 JIAh-h
