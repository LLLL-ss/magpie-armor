# Changelog

## Unreleased — 评审修正（PR #1 之上）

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

### 测试
- 新增 5 项：真实 HY id 的锚点、正常聊天不被钉 bash、额度耗尽不重试、长 `Retry-After` 不阻塞、正文含 `[DONE]` 仍补终止帧。全量 58 通过。

## Unreleased — reliability & testability pass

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

## Unreleased — per-model armor packs & family routing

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
