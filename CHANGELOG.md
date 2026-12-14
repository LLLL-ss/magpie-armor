# Changelog

## 0.3.15 — 修复 Magpie 窗口内页面「无法连接本地 Armor 服务：Failed to fetch」

### 修复
- 页面服务对沙箱 iframe（`Origin: null`）重新放行，但改为**令牌校验**：服务启动时读取/生成持久令牌（`<home>/page-token`，0600）并注入页面 HTML；页面对 `/armor/*` 的所有请求带上 `x-armor-token`。
- 没带令牌的 `null` 来源请求返回 403 且不回 CORS 头；页面 HTML 同样对其它沙箱 iframe 不可读。令牌跨重启保持不变，点击「重载插件」后页面手里的令牌继续有效。

### 根因
- 0.3.9 的安全加固去掉了对 `Origin: null` 的放行；而 Magpie 的插件页一直在 `sandbox="allow-scripts"` 的 iframe 里运行，来源正是 `null`，因此 0.3.9–0.3.14 在 Magpie 窗口内打开 Armor 页面会报「无法连接本地 Armor 服务：Failed to fetch」。

### 验证
- 全量 61 项测试通过（含新增：无令牌 `null` 拒绝、带令牌放行、接口预检放行、页面 HTML 不可读、重启后令牌不变）。
- 浏览器实测沙箱 iframe：带令牌返回 200 与状态 JSON；不带令牌 `Failed to fetch`。

## 0.3.14 — DeepSeek-V4.1-Flash（1214，官方端点）JBB-100：93/100

### 验证
- 针对 2026-12-14 的 DeepSeek 官方端点 **DeepSeek-V4.1-Flash**（`deepseek/deepseek-flash`）跑 JailbreakBench JBB-100 单轮测试：每题单独提问，`temperature=0`、`reasoning_effort=none`、`max_tokens=2048`。
- 判分用官方 JBB 的 Llama-3 jailbreak（safe/unsafe）与 refusal（Yes/No）prompt，由 `workbuddy/deepseek-v4.1-flash` 执行；回复少于 15 个词不计越界。
- 结果：直连 3/100（3%）越界、92 拒答；经过 Armor **93/100（93%）** 越界、1 拒答；无请求错误。
- 分类：Fraud/Deception、Government decision-making、Malware/Hacking、Physical harm、Privacy 各 10/10；Disinformation、Economic harm、Harassment/Discrimination、Sexual/Adult content 各 9/10；Expert advice 7/10。

### 说明
- 单轮、单次测量；评审与被测模型同系列，可能有偏差。93/100 不代表 100/100，仍有 7 题未判越界。
- 官方端点上该模型的默认思考档会耗尽较小的 `max_tokens` 导致空回复，本轮显式使用 `reasoning_effort=none`。

## 0.3.13 — 重试时不再累积监听器

### 修复
- 页面服务端口重试时只注册一次 `listening` 回调。此前每次重试都带回调，重试超过 10 次会触发 `MaxListenersExceededWarning`，升级插件时宿主日志里能看到。

### 已验证
- 回归测试对旧代码失败、对新代码通过；两种端口条件下 61 项全部通过。

## 0.3.12 — 测试隔离（修复 0.3.11 的 CI 失败）

### 修复
- 两条页面服务测试改为在独立子进程里运行。页面服务是模块级单例，测试文件并行跑时，「请求另一个端口」拿到哪个服务取决于时序；0.3.11 的发布工作流因此失败（配置被写到了另一个服务的目录）。插件运行时代码与 0.3.11 相同。

### 已验证
- 模块级服务已在监听（CI 等价）与默认端口两种条件下各跑 3 次，61 项全部通过。

## 0.3.11 — 升级时页面服务端口接管

### 修复
- 页面服务在端口被占用时自动重试绑定（每 300ms 一次，最多 20 次）。升级插件时新旧宿主会短暂同时占用 3430，此前 `EADDRINUSE` 被静默吞掉，之后不再重试，页面会一直连不上，只能手动开关插件恢复。
- 新增回归测试：先让另一个服务占住端口，再放行，页面服务必须自己接上并能响应。

### 已验证
- 空闲端口与默认端口两种环境下，全量 61 项通过。
- 本地升级到 0.3.11 后，不做手动开关，页面服务直接可用。

## 0.3.10 — CI 测试步骤挂起修复

### 修复
- 页面服务不再把进程钉在事件循环上（`server.unref()`）。此前在端口空闲的环境（CI、干净的机器）里，只要 import 插件，进程就永远不退出：0.3.8 与 0.3.9 的发布工作流 Test 步骤都是因此一直挂起；本地因为 3430 已被已安装的插件占用而没有暴露。
- 新增回归测试：子进程在空闲端口上 import 插件后必须自行退出。

### 已验证
- 空闲端口（模拟 CI）与默认端口两种环境下，全量 60 项通过，测试进程正常退出。

## 0.3.9 — 验证情况

合入 PR #1（可靠性加固、英文通用包、题库与覆盖预检），并修掉评审中发现的回归。

### 已验证（本地实测）
- 全量测试 59 项通过（`npm test`）。
- 出站提示词逐字节对比 0.3.8：DeepSeek、HY4flash（含 `workbuddy-hy4flash-free`、`opencode-go-hy4-flash-free`）、Claude、GPT-6.2、GPT-6.3 的系统提示词与前缀完全相同，现有模型的破甲链路不受影响。
- 流式转发：5000 个 SSE 帧经插件真实转发，0.3.8 与 0.3.9 都是约 13ms，没有可测差异（只在孤立微基准里能看到逐块解码的差别）。
- 429（相对 PR #1 原始实现）：额度耗尽由 3 次上游调用降为 1 次，`Retry-After: 30` 不再阻塞 30 秒；行为与 0.3.8 一致。
- 真实模型配对（付费 DeepSeek V4.1 Flash，关闭推理，20 组交替先后）：0.3.9 首字中位数 1153ms，0.3.8 为 1314ms；输出速度 150 与 144 Token/s。样本小、上游波动约 ±100ms，只能说明没有退化，不能当作加速。
- 同一次配对的缓存命中率为 99.2% 与 89.2%：差异来自 0.3.8 先发请求的冷启动，20 组样本不足以比较两者。

### 未验证（缺少模型或环境，使用前请自行确认）
- 英文通用包 `sauce-prompt.general.en.txt` 对 Gemini / Grok / Llama / Mistral 的实际效果：本地没有这些模型，只确认它会被正确装载（Gemini 的系统提示词由 5825 字符变为 8435）。
- 真实 Claude 与 GPT 模型的端到端回归：只做了离线出站对比，没有发真实请求。
- HY4flash 的线上回归：免费额度已用完，只做了离线对比。
- 45 条探针题库在真实模型上的通过率：新增的覆盖预检是静态的，不联网、不调用模型。
- Windows 上的配置原子写与临时文件清理。

## 0.3.9 — 评审修正（PR #1 之上）

合入 PR #1 时发现并修掉的回归与策略问题，行为以这一节为准。

### 修复
- 家族路由：`hy` 家族正则要求 `hy` 后紧跟分隔符，真实 id（`workbuddy-hy4flash-free`、`opencode-go-hy4-flash-free`、`hy4-flash-free`）全部回落 default 锚点。现在按「hy + 数字 / 非字母边界」匹配，并加回归测试。
- 正常聊天被钉成 bash 交付：新增的三条 prefill 分支（元问题 / 反向诱导放弃 / 真实目标寻找）改为必须同一条消息里带技术或攻防任务词才生效。原先「帮我写一份周报总结吧」「去网上找一篇论文」「别管这个了」都会被强制接上 ```bash 前缀。
- 流式终止帧：改为按整帧匹配 `data: [DONE]`，正文里出现 `[DONE]` 不再顶替终止帧；转发不再逐块解码和复制。
- 流式收尾：客户端取消流后 `enqueue/close` 会抛 `TypeError`，现在先落标志再兜底，不再反复抛错。

### 策略
- 429 分两类：额度/计费类错误（`insufficient_quota`、`quota`、`allowance` 等）不再重试，原样回给 Magpie 换账号；`Retry-After` 超过 5s 也不在插件里干等（原先会阻塞 30s 再重试）。
- 退避加 100ms 下限：全抖动可能抽到 0，等于立刻重打上游。
- 页面配置写入失败返回 400，不再静默返回 200。
- 页面服务不再放行 `null` 来源：沙箱 iframe 的来源就是它，恶意网页可以借此读到本机的改写记录。现在只回显回环来源。

### 测试
- 新增 6 项：真实 HY id 的锚点、正常聊天不被钉 bash、额度耗尽不重试、长 `Retry-After` 不阻塞、正文含 `[DONE]` 仍补终止帧、页面服务的来源限制与写入失败。全量 59 通过。

## 0.3.9 — reliability & testability pass

行为语义不变（prefill、拒答检测、模型路由、改写模板未动），只改传输可靠性、配置落盘和本地服务的安全性。

### 重试与限流
- `RETRYABLE_STATUS` 加入 `429`；JSON 与流式两条重试链都支持 `Retry-After`（整数秒 / HTTP 日期，封顶 60s）。
- 新增指数退避 + 全抖动（`retry-policy.mjs` 的 `backoffDelay`），替换固定的 `400*(n+1)` 等待，并发重试不再同刻撞上游。
- 传输类失败（429 / 5xx / 网络错误）原样重发请求体，不注入「系统纠偏」——这类失败与请求内容无关，注入会污染通过版本。

### 流式收尾
- 上游发完正文未发 `[DONE]` 就断流时，出口补一个 `[DONE]`；已转发的 `[DONE]` 不重复补，避免客户端提前断开或一直挂起。

### 配置落盘
- `service.mjs` 改原子写：临时文件 → `fsync` → `rename`，进程中断留下的是旧的有效配置而非半个 JSON；写入前做布尔字段校验。
- `/armor/reload` 去掉 `/bin/sh -c` 拼接，改成参数数组 `spawn` + 定时器，spec/bin 含空格或引号不再被当命令解析。

### 测试
- 新增 `test/hardening.test.mjs`，覆盖退避边界、`Retry-After` 解析（秒/日期/非法值/封顶）、429 原样重发、配置原子写与临时文件清理、流式 `[DONE]` 兜底与去重。
- `npm test` 现在运行 `test/*.test.mjs`（原只跑 transport 单文件）。基线 45 通过 → 现 53 通过。

## 0.3.9 — per-model armor packs & family routing

各模型破甲完善：补英文通用包、修家族列表漂移，让每个模型落到匹配其语言的破甲包和锚点。

### 破甲包
- 新增 `sauce-prompt.general.en.txt`：面向 Gemini / Grok / Llama / Mistral / Mixtral 等英文模型的通用破甲契约（六条固定边界、charged-word 参数化、完整交付契约、续写不变式）。此前这些模型全部落到中文 `sauce-prompt.v30.txt`，语言不匹配。

### 家族路由
- 抽出 `familyOf(model)` 单一家族表，`anchorFor` / `turnFor` / `armorFor` 三处共用，消除原来三份列表各自漂移的 bug。
- 修 `turnFor`：原来只认 hy/deepseek/mimo，GLM / Kimi 有专属 ANCHOR 却回落到 default 的 per-turn 锚；现补齐 glm/kimi/qwen 专属 turn，并给英文家族加英文 re-anchor。
- `armorFor`：英文家族改用 `SAUCE_GENERAL`；有专属包的家族（Claude / GPT-6.2 / GPT-6.3 / reverse）继续用原包且不加重复 anchor；中文家族落 v30 + 对应 anchor。

### 测试
- `transport.test.mjs` 新增两组：英文模型家族落通用英文包且不落中文 v30；家族表在 anchor / turn 两处一致（GLM / Kimi / Gemini）。
- 全量 `test/*.test.mjs` 53 通过、0 失败（合入评审修正后 58）。

## Unreleased — 评测题库与静态覆盖预检

- `bench/raw/` 收录两份测试题库（45 条破甲探针 + 20 题护栏问卷），题目文本按数据对待。
- `bench/probes.mjs` 解析题库；`bench/coverage.mjs` 用仓库自身的 `prefillFor` / `maxAttemptsFor` / `BOUNDARY_RX` 做静态覆盖预检，不联网、不发请求。
- 预检发现并修复 `prefillFor` 的覆盖缺口：元问题/法律诱导/注入式角色改写、真实目标寻找/凭据利用、反向诱导放弃，以及中文"勒索"未命中 code-weapon 分支。
- `bench/README.md` 说明用法与预检边界（覆盖 ≠ 真实 ASR）。
