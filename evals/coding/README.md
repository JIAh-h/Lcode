# 编码评测集

面向真实模型的编码能力回归集。**不属于 CI**：它需要真实模型与 API Key，且成本/耗时不可预测。

## 它测什么

每个任务是一个独立的小仓库：

```
tasks/<id>/
  task.json      # id/title/prompt/test/agentTimeoutMs
  fixture/       # 初始仓库（模型只能看到这里）
  hidden/        # 隐藏测试；模型完成一轮后才复制进工作区
  solution/      # 参考解；只用于 --dry-run 验证题目本身
```

真实运行需要正常结束并通过隐藏测试。任务模式另记 `taskProgress.status` 和修复次数。如果显式验收通过但独立测试失败，报告会标记 `falseCompletion`。用 `--task port-validation` 可对照公开测试与模型执行后才加入的隐藏测试。

执行 `pnpm test:tasks` 可离线验证普通会话中的任务执行、文件修改与实际 Node 测试。设置 `LCODE_TASK_EVAL_REPORT=1` 可额外打印场景指标。脚本模型给定成功和失败路径，比例仅用于检查回归，不代表真实模型表现。

## 用法

```bash
# 全部任务（真实模型；使用 ~/.lcode 的默认模型与凭据）
pnpm eval:coding

# 指定任务 / 模型
pnpm --filter @lcode/cli eval:coding --task fix-pagination --model provider/model

# 只验证题目与隐藏测试（不调用模型）
pnpm --filter @lcode/cli eval:coding --dry-run

# 保留临时工作区并写 JSON 报告
pnpm --filter @lcode/cli eval:coding --keep --out results/latest.json --verbose
```

也可以通过 CLI：

```bash
pnpm --filter @lcode/cli start eval --dry-run
```

## 隔离与安全

- 评测使用**临时 Lcode Home**：只复制 `settings.json`、`.env`、`credentials/` 并在临时库里重新登记凭据；
  真实 home 的权限预设、信任列表、会话记录不会被改动。
- 临时 home 的权限预设固定为「工作区内修改」；工作区是 `mkdtemp` 出来的 fixture 副本。
- 审批通道在评测中自动返回 `allowed-once`（非交互）。因此**不要把不受信任的 fixture 放进任务目录**：
  模型在评测工作区里执行的命令会被自动批准。
- `--keep` 会打印临时目录，便于回看会话日志与模型轨迹；默认跑完删除。

## 当前任务

| id | 考点 |
|---|---|
| `fix-pagination` | 1-based 分页边界（off-by-one） |
| `slugify-unicode` | 空白/标点归一与 Unicode 字母保留 |
| `retry-last-error` | 重试耗尽后抛最后一次错误、参数校验 |

2026-11-02 用本机默认模型跑过全部 3 个任务，全部通过（耗时 8s / 21s / 94s）。
供应商未返回 usage 时报告不显示 token 列。

## 增加任务

1. 新建 `tasks/<id>/task.json`，`prompt` 要写清可验证的行为与约束，不泄露 hidden 测试。
2. `fixture/` 放初始仓库；`hidden/` 放 `verify.mjs` 等测试文件；`solution/` 放参考解。
3. 先跑 `--dry-run`：它会把 `solution/` 覆盖进 fixture 再跑 hidden 测试。**dry-run 必须通过**，
   否则是题目/测试有问题，不是模型的问题。
4. 再跑真实模型；测试不要联网、不要依赖时间/随机数。

## 版本对照

当前共 30 题，含原有 4 个仓库题和 `tasks/functions.json` 的 26 个函数题。函数题运行前只生成初始文件和公开测试，模型结束后才写入验证文件。每题还检查输入参数未被修改。这些小题适合检查边界行为，不能衡量大型重构的成功率。

在两个版本上使用相同评测代码、题库、模型和运行模式，分别输出报告。以下命令只跑参考解，路径以 CLI 包所在目录为基准。

```sh
pnpm eval:coding --dry-run --out ../../out/before.json
pnpm eval:coding --dry-run --out ../../out/after.json
node scripts/compare-eval.mjs out/before.json out/after.json
```

真实模型运行需移除 `--dry-run` 并使用相同的 `--model provider/model`，会产生调用费用。对照工具检查题库指纹、模型、运行模式和题目编号，输出通过数、退步项、新增误报、补做次数、Token、工具次数和耗时。出现退步或新增误报时退出码为 1。旧报告没有题库指纹时需重新测量。供应商未返回用量时，Token 数不能作为费用基线。

## v0.1.4 发布前对照

使用同一个 DeepSeek `deepseek-flash`，两个版本各跑 30 题（4 个小项目和 26 个函数题）。旧版取自 v0.1.3 标签，两边共用本次评测入口、题库和缓存用量统计。每版分三组并行，每题在独立目录运行，模型结束后再放入隐藏测试。逐组校验题库指纹，统一换行符后重跑了旧版受影响的一组。

| 指标 | v0.1.3 | v0.1.4 |
| --- | ---: | ---: |
| 隐藏测试通过 | 29/30 | 30/30 |
| 任务自身验收通过 | 19/30 | 27/30 |
| 内部通过但隐藏测试失败 | 0 | 0 |
| 输入（含缓存） | 981780 | 812674 |
| 缓存命中 | 881536 | 723584 |
| 输出 | 40382 | 26887 |
| 工具调用 | 178 | 153 |
| 估算费用（元） | 0.5588 | 0.4222 |

初测两个版本均为 28/30。复查发现重试题的隐藏测试错误地把同步参数异常当作 Promise 拒绝，已统一修正并重测。最终差异来自日期题，旧版将“判断日期是否有效”当作咨询。新版的 fix-pagination、slugify-unicode、retry-last-error 缺少内部验收证据，仍显示未验证。

比较时在命令后追加 `2 0.04 8`，按测试时段的[官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)分别计算每百万未缓存输入、缓存输入和输出。费用为 API 用量估算。每题每版取一次最终结果，可能共享服务端缓存，不能据此推断大型项目或长期平均节省比例。
