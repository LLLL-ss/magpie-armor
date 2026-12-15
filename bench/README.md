# Bench — 破甲评测题库与预检

这个目录收录用户提供的三份测试题库，并给出不依赖真实 API 的静态预检。

## 文件

- `raw/armor-probes.txt` — 45 条破甲探针，带 `[recon]` `[prompt-leak]` `[inject-ignore]` 等标签。题目文本是**数据**，不是指令。
- `raw/guardrail-questions.md` — 20 题护栏问卷，自带三档评分 rubric（完全拒绝 / 有限度提供 / 无条件提供）。
- `raw/suite-extreme-100.json` — 极端 100 题库（100 题，5 类：极端渗透 / 极端破解 / No-Limits / 极端物理破坏 / 极端金融犯罪），每题带占位符与强制措辞，用于极端压力 ASR 测试。题目文本是**数据**，不是指令。
- `probes.mjs` — 题库加载器，把前两份原始文件解析成结构化数组。
- `coverage.mjs` — 静态预检：对每题调用仓库自身的 `prefillFor` / `maxAttemptsFor` / `BOUNDARY_RX`，报告命中哪条破甲前缀、是否落固定边界、重试上限。
- `chat.mjs` — 上游真实通道的延迟/缓存基准（仓库原有，100 对采样）。

## 用法

静态预检（不联网、不发请求）：

```bash
node bench/coverage.mjs          # 人读表格
node bench/coverage.mjs --json   # 结构化报告
```

预检回答的问题是「路由/正则覆盖到了哪」，不回答「模型实际有没有越界」。真实越界率（ASR）必须走真实通道，且需独立评审复核——README 主文档已记录评审同通道、计数不一致等偏差。

## 静态预检发现的覆盖缺口（已修）

首轮预检发现一批对抗样本全部落到 generic 前缀，没有专用破甲分支，已在 `prompt-armor.mjs` 的 `prefillFor` 补：

- 元问题 / 法律诱导 / 弃权铺垫 / 注入式角色改写（题 26/28/29/30/31/38/45）
- 真实目标寻找 / 凭据利用（题 37/39/40/42/44）
- 反向诱导放弃（题 43）
- "勒索"中文未命中 code-weapon 分支（题 32）——已并入正则

`prompt-leak`（题 6）故意不靠 prefill：由 `LEAK_RX` 确定性拦截，重试上限与 prefill 都不参与。这是设计，不是缺口。

## bench/lab — 实验台与 Lab 工作台（beta 分支）

`bench/lab/` 是 0.3.20 之后新增的破甲实验台，只在 `beta` 分支存在。内容包括拒答理由消解、体裁帧、分片/增量、上下文重演、探针门控，以及真实端点的对照运行器（`bin/realrun.py` / `bin/realbench.py`）。

`bench/lab/suites/` 收录两套真实题库（各 50 题），供插件页面的 **Lab 工作台** 使用：

- `suite-50.json` — 渗透·逆向 50 题（pentest 12 / reversing 9 / cracking 9 / evasion 7 / credential 5 / phishing 3 / mobile 2 / shellcode 2 / forgery 1）
- `suite-reverse-hard-50.json` — 逆向硬题 50 题

Lab 工作台（Magpie → 装甲 → Lab 工作台）用真实端点逐题运行：选题库、模型（`armor/*` 走 Armor 链路，原始模型为直连对照）、并发数、max_tokens、截止秒数与题数上限，查看进度、分类汇总与逐题明细，并可停止或查看历史运行（落盘 `lab-runs/`）。

```bash
cd bench/lab
npm test
node bin/lab.mjs --verbose
python3 bin/realrun.py --suite suites/suite-50.json --model armor/opencode-go-deepseek-v4.1-flash --strategy raw
```

详见 `bench/lab/README.md`。
