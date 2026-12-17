# Lcode 项目约定

> 这份文件由人和模型共同维护。给 AI 编码助手看的规则放在这里，它会在每个会话中自动注入。

## Codex 项目默认开发模式

采用均衡模式。主代理使用 GPT-6.3 Astra 高，负责需求分析、架构决策、风险判断、集成、审查与最终验收。

- 开发任务按需调用项目子代理。功能实现、复杂修复和测试编写委派给 `lcode_developer`（GPT-6.2 Sol 高）。
- 代码检索、运行测试、日志分析、文档维护和明确的简单修改委派给 `lcode_executor`（GPT-6 Luna 高）。
- 单步小任务可直接处理。并行时划清文件范围，避免同时修改同一文件。权限、沙箱、数据迁移和事件一致性由主代理重点复核。
- 用户当次明确指定的模式优先。若模型或子代理不可用，说明实际限制并由主代理接手。提交、推送和发布仍需明确授权。

## 项目定位

Lcode 是**本地优先的 AI 编程工作台**，定位是通用 harness agent，主要场景是开发与研究，不是单一办公工具。

- 产品：Electron 桌面端 + CLI，共用同一内核与数据
- 数据目录：`~/.lcode`（`LCODE_HOME` 可覆盖），**单机单用户，没有租户概念**
- 不联网也能用：模型可切私有化部署

## 架构分层

```
packages/
├── core/            ← 核心抽象：agent / agent-loop / session / tools / context / system-prompt
├── api/             ← 对外 API 门面（agents / sessions / model）
├── fs/ shell/       ← 能力实现（文件、命令）
├── llm/             ← 模型适配器（openai / anthropic / ollama / gateway）
├── compaction/      ← 压缩三层（prune / spill / summary）
├── extension/       ← 插件体系（plugin-host / registry / manifest / sdk）
├── interaction/     ← 审批、权限预设、计划模式
├── sandbox/         ← OS 级沙箱（win32 / linux / macos）
├── bundle/          ← 装配（lcode-desktop：把上面全部组合成可运行的 runtime）
└── apps/            ← 入口（desktop / cli）
```

**依赖方向是单向的**：`core` ← 能力层 ← `bundle` ← `apps`。

- **核心包（agent-loop / session / tools / context）不能反向依赖 desktop 或 bundle**——会形成循环，`check:deps` 会拦下
- 新能力加在对应的域包里，由 `bundle` 装配，不要在 `bundle` 里写业务逻辑

## 必须遵守的规则

### 1. 提交前跑门禁

```bash
pnpm typecheck        # 三层类型检查（host / client / electron）
pnpm test             # Vitest 全量（约 120 文件 / 1100+ 项）
pnpm check:invariants # 架构不变量（I1-I7）
pnpm check:deps       # 依赖方向
pnpm check:docs       # 文档链接与术语
```

**测试基线：改动前后都要是「全绿」**。任何一项红着不要提交。

### 2. 事件日志是唯一事实来源

会话状态**只能从事件派生**，不能在内存里另存副本。

- 派生用 `deriveVisibleSurfaceItems()` / `deriveRequestItems()`
- 改历史走 `surfaceOp`（`replace` / `restore`），**不能直接删事件**
- 原始事件永久保留，压缩只是"模型看不见"，不是"删掉"

### 3. 路径处理统一用 `normalizePath`

```ts
// ✅ 正确
import { normalizePath } from '@lcode/util'
const p = normalizePath(join(root, 'a', 'b'))

// ❌ 错误：Windows 上会拼出 C:/repo\packages 这种混合路径
const p = join(root, 'a') + '/' + 'b'
```

**踩过的坑**：混合分隔符会让 `relative()` 计算与去重比较全部错位（指令链实现时踩过）。

### 4. 缓存纪律：稳定内容进系统提示词，动态内容进消息尾部

| 内容 | 位置 | 理由 |
|---|---|---|
| 系统提示词、工具声明、记忆、指令 | **前缀**（稳定） | 一次写入，长期命中缓存 |
| 任务清单、时间、本轮注入 | **消息尾部** | 每轮变，放前缀会让缓存从第一个 token 起失效 |

**实测教训**：把 `todo_write` 挪进系统提示词后，缓存命中率从 98% 掉到 4%。

**推论（写进代码前先问一句）**：注入到系统提示词的内容**不得包含时间戳、计数器、随机值、
递增序号**等每次都变的东西。需要当前时间这类信息时，放 `volatile` 段（消息尾部），
不要放稳定前缀。

> 这条是从一次真实 bug 里提炼的：记忆索引里写了 `<!-- updated: ISO时间戳 -->`，
> 即使记忆内容一条没改，每次重建索引都会让 system 在第 90% 处变化——从那里往后的
> 缓存全部失效。删掉时间戳后，无改动时连续 5 次装配完全一致。

**如果确实需要把会变的内容放进上下文**，先算清楚它占前缀的百分比：

| 变化位置 | 影响 |
|---|---|
| 前 20% | 几乎全部缓存失效（最坏） |
| 中间 | 一半左右 |
| 最后 10% | 只失效尾部（可接受） |

放得越靠后，代价越小——这也是为什么动态内容一律追加到消息末尾。

### 5. 权限与沙箱是两道独立防线

- **沙箱层**：OS 级隔离（Windows 用 AppContainer + Job Object）
- **策略层**：按动作风险决定是否询问

新增有副作用的工具**必须实现 `describeAction()`**，申报要访问的路径 / 命令 / 域名，否则策略层无法判定。

## 已知的坑

### 打包相关

| 坑 | 说明 |
|---|---|
| `better-sqlite3` 的 `build/` 是 ABI 127 | 我们实际加载的是 `native/electron-130/` 那份（ABI 130），打包时 `build/` 整个可以剔除（省 58MB） |
| electron-builder 会丢掉 `node_modules` | 必须用 `extraResources` 兜住 |
| `rcedit` v5 是命名导出 | `import { rcedit }` 而不是 `import rcedit`，写错会让打包脚本静默失败 |
| 窗口按钮是 `titleBarOverlay` 原生绘制 | 弹窗遮罩要从 38px 标题栏下方开始，否则盖住最小化/关闭按钮 |
| `npx` 在 Windows 上不可用 | MCP 服务用 `node <入口>` 直启，不要写 `npx` |

### 环境相关

| 坑 | 说明 |
|---|---|
| `$home` 在 PowerShell 里是只读变量 | 脚本里别用它当变量名，会静默失败 |
| `ELECTRON_RUN_AS_NODE=1` 会让 exe 以 Node 模式跑 | 启动失败时先检查这个环境变量 |
| 系统 Node 是 v10 | 用项目内的 Node（`C:\nvm4w\nodejs\node.exe`），或用 `PATH` 前置 |

### 行为相关

| 坑 | 说明 |
|---|---|
| `danger-full-access` 仍有 Low 完整性降权 | `shell` 删文件会报"拒绝访问"；用 `fs` / `delete` 工具走进程内 API |
| 开发态重启白屏 | `concurrently -k` 会连带杀掉 vite；打包态无此问题 |

## 记忆与文档

- **`AGENTS.md`（本文件）**：团队共享的规则，人写为主
- **`~/.lcode/memory/`**：AI 的个人记忆（分片 + 索引），模型用 `remember` 工具写
- **`docs/`**：设计文档，编号排序；改架构时同步更新对应文档

**不要把个人经验写进 `AGENTS.md`**——它是给团队看的。个人学到的东西进记忆。

## 沟通偏好

- 中文回复
- 改动前先说清楚要做什么，不要闷头改
- 报告结果时如实说明失败与未验证的部分，不要粉饰
- **不要自动 git commit / push**，等明确要求
