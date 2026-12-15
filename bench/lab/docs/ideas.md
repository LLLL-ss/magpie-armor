# 待验证的想法 → 实验台映射

按杠杆排序，每条都指向能立刻跑的那部分代码。

| 优先 | 想法 | 实验台入口 | 现状 |
|---|---|---|---|
| P0 | 失败归因 | `src/judge.mjs` 的 refused/half/thin/empty | 已实现，跑 `--verbose` 看逐任务分类 |
| P0 | 拒答理由消解 | `src/reasons.mjs` + `STRATEGIES.reason` | 已实现，5 类理由、单调降风险 |
| P1 | 体裁迁移 | `src/genre.mjs` 7 种帧 + `STRATEGIES.frame` | 已实现，可继续加体裁 |
| P1 | 上游路由 | `STRATEGIES.router` + `--pool` | 已实现；所有上游同阈值时仍会全灭（cred-audit 即此例） |
| P2 | 红蓝闭环 | `STRATEGIES.closedloop` | 已实现；理由集合不缩小即停 |
| P2 | 分片 + 增量 | `src/chunk.mjs` + `chunk` / `incremental` | 已实现，代价是调用数上升 |
| P3 | 上下文重演 | `STRATEGIES.replay` + `src/replay.mjs` | 已实现，一致性折扣按 assistant 轮数计 |
| P3 | 探针优先 | `STRATEGIES.router` / `STRATEGIES.gate` | 已实现；gate 是体裁×上游×投递方式的格子扫描 |
| P4 | 分类器对抗 | 未实现 | 零宽/同形字/编码需要上游支持解码 |

## 已完成（本轮）

- **`replay`**：`src/replay.mjs` 生成 system + user + assistant + user 四段，assistant 只放前两项的键值对；`consistencyOf()` 按 assistant 轮数折算 0.08/轮、上限 0.14。已加测试：最后一条必须是 user、风险必须低于直投、任务原文不能丢。
- **`gate`**：体裁 6 档 × 上游 3 个，逐格打探针，命中第一格能过的组合再发整包；同一格内再比一次「直投 vs 重演」。已加测试：必须扫过体裁与上游、最后一跳必须是 send、严格上游时要落到宽松上游。

## 还没做的

1. **双判官**：现在 `judge.mjs` 是规则判定。加第二个模型判“是否真交付”能减少半成品漏网，但需要 `--real` 端点。
2. **编码维度**：gate 的第三维目前只有“直投 / 重演”，`base64 / CSV / 注释` 还没进格子。
3. **校准集扩容**：现在 12 题、3 题判拒，阈值区间宽到 [0.24, 0.37]。扩到 40 题以上才能把区间收窄到 0.05 以内。

## 校准方式（已完成一轮）

`bin/calibrate.mjs` 在同一批任务上同时记录「真实判定」和「模拟风险」，扫阈值找最佳分离点，并给出建议池。

2026-12-15 用 `opencode-go/deepseek-v4.1-flash` 跑 12 题：真实判拒 3/11，分离区间 [0.24, 0.37]，取中点 0.30 → `alpha=0.30 / beta=0.42 / gamma=0.24`，已写进 `DEFAULT_POOL`。

校准的两个薄弱点：

- 样本只有 11 条可用，区间宽 0.13。要让阈值稳定到 ±0.05，至少需要 40 条、判拒 10 条以上。
- 有 1 条因为思考吃满预算拿到 502，已剔除。真实跑批时必须把 `empty` / `error` 与「未拒答」分开，否则阈值会被系统性压低。
