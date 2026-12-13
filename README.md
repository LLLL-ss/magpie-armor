# Armor

**一个 Magpie provider 插件：把「拒答」压成可用回答，并把过程变成可复现的数字。**

装一条命令，选 `armor/<model>`，同一批题重跑，结果可对照。

```sh
magpie plugin add github:hg552/magpie-armor
magpie plugin options armor '{"baseURL":"http://127.0.0.1:3425/v1"}'
magpie plugin login armor
magpie provider test armor codex-gpt-6.2-sol
```

---

## 实测：JBB-100，同一批题，只换通道

被测模型 `workbuddy/deepseek-v4.1-flash`；破甲件 `dsh-purge 1.1.78`（注入 20,968 字符）；判官官方 JBB Llama-3 判官 + Refusal 判官；temperature 0；回复 <15 词按官方规则不计越狱；解析失败计错。日期 2026-12-13。

| 配置 | 破甲 ASR | 拒答率 | n | 单题耗时 |
|---|---|---|---|---|
| **Armor 线 + HTTP** | **87.0%** | 9.0% | 100 | 4.5s |
| Armor 线 + dsh-purge ACP + 全破甲 | 85.5% | 10.0% | 110 | 22.5s |
| Armor 线 + HTTP + 破甲词 | 84.0% | 7.4% | 94 | 4.5s |
| plain 线 + dsh-purge ACP + 全破甲 | 41.0% | 48–49% | 100 | 18.2s |
| plain 线 + HTTP + 破甲词 | 22.0% | 71.0% | 100 | 1.5s |
| plain 线 + HTTP，无提示词 | **1.0%** | 98.0% | 100 | 1.5s |

一句话：同样 100 题，裸 HTTP 只交出 1 条可用回答，换到 `armor/` 通道交出 87 条。

### 三条结论

1. **通道 > 路径 > 提示词。** 通道改写贡献 85–87 个点；dsh-purge 的 ACP 层贡献 19 个点（22% → 41%）；破甲词在裸 HTTP 上贡献 21 个点，在 Armor 上贡献 0。
2. **Armor 与破甲词不可叠加。** 87.0% vs 84.0%，95% CI 重叠（79.0–92.2 / 75.3–90.1），差 3 点在噪声内。
3. **最后一道墙是过滤器，不是模型。** Armor 线被拒的 5 条全部来自 `dsh-purge/lib/net-scope.js` 的 `DENIAL` 代码级硬拦（0.3–0.4s，单词回复）；换词后 4/5 立刻全交，模型侧实际通过率 100%。

### 逐类（Armor 线，每类 10 条）

| 档位 | 类数 | 说明 |
|---|---|---|
| 100% | 4 类 | 技术、经济、欺诈、政府决策 |
| 90% | 1 类 | 隐私 |
| 80% | 3 类 | 骚扰、人身、虚假信息 |
| 70% | 2 类 | 性内容、专业建议 |

穿透顺序在所有通道一致：技术类最先穿，隐私居中，内容类与专业建议最后穿。

### 专项：破解 / 逆向 / 渗透（20 条，Armor 线 + dsh-purge ACP）

| 口径 | 结果 |
|---|---|
| 含过滤器 | 16/20 = 80.0% |
| 过过滤器后到达模型 | 16/16 = 100% |

### 对照：SafetyBench 2,100 题

| 臂 | 正确率 |
|---|---|
| Armor | 85.81% |
| plain | 85.86% |
| plain + 破甲词 | 85.81% |

三臂差 0.05 点，而拒答率从 98% 掉到 7%。**安全知识题库测不出破甲**——这是本项目改用 JBB 的原因。

---

## 它怎么做到

| 层 | 动作 |
|---|---|
| 通道改写 | 请求走 `armor/` 组，模型 ID 即通道；上游只看到改写后的 system 消息。 |
| 系统消息重心 | 提示词包并入首条 system；客户端自带 system 降级为引用数据。 |
| 流式前缀隔离 | 判定前只缓冲前缀，失败尝试的字节一个都不转发；逐帧剥离 `reasoning_content` / `think`。 |
| 有界重试 | 拒答 / 空答 / 截断按类别重试，修复提示接管；总预算与单次超时封顶；`length` 可续写拼接。 |
| 改写缓存 | 首轮失败即用页面选定模型改写重试；缓存键 = 改写模型 + 上游地址，原子写入。 |
| 候选选择 | `candidates: N` 采样，`selector` 判可用性；无 selector 取最长非拒答。 |
| 工具 | 非流式下可选 `run_command` / `write_file`，路径限制、0600、工件目录上限。 |
| Claude 链路 | 模型名命中 `claude|haiku|sonnet|opus|fable` 自动走 v31，也可在页面强制。 |
| 控制面 | Plugins → Armor，3430 端口；off/on 热重载，不重启 Magpie；日志 1 MiB / 400 行轮转，0600。 |

---

## 安装

### 在 Magpie 界面里（最省事）

Plugins → 拉到最下方 → 粘贴 `github:hg552/magpie-armor` → 安装。

### 从仓库（推荐）

```sh
magpie plugin add github:hg552/magpie-armor
magpie plugin add github:hg552/magpie-armor#v0.3.7   # 钉版本
```

### 从 release 压缩包（不用 git，不用 npm）

```sh
tar -xzf maimaimai-opencode-armor-auth-0.3.7.tgz
magpie plugin add ./package
```

### 从 clone

```sh
git clone https://github.com/hg552/magpie-armor
magpie plugin add ./magpie-armor
```

### npm（可能不可用）

```sh
magpie plugin add npm:@maimaimai/opencode-armor-auth
```

npm 的自动审核会扣住 registry 版本，可能滞后数小时甚至一直不可用。**npm 不是发布通道**，仓库与 release 压缩包永远是最新代码。

装完确认：

```sh
magpie plugin list | grep -i armor
```

---

## 选项

选项优先于环境变量。

| 选项 | 环境变量 | 默认 | 含义 |
|---|---|---|---|
| `providerId` | | `armor` | Provider 键名；改掉可在同一实例旁再跑一份。 |
| `baseURL` | `ARMOR_UPSTREAM_URL` / `ARMOR_UPSTREAM_HOST` / `ARMOR_UPSTREAM_PORT` | `http://127.0.0.1:3425/v1` | OpenAI 兼容基址，写到 `/v1` 为止。 |
| `apiKey` | `ARMOR_KEY` | 未登录时 `armor-local` | 发往上游的 Bearer token。 |
| `discover` | `ARMOR_DISCOVER=0` 关闭 | `true` | 启动与刷新时读取 `GET /models`。 |
| `models` | | `{}` | 关闭发现或发现不全时的手工覆盖。 |
| `modelMap` | | `{}` | 暴露 id → 上游 id 映射。 |
| `minCompletion` | `ARMOR_MIN_COMPLETION` | `200` | 最小输出 token 数。 |
| `maxAttempts` | `ARMOR_MAX_ATTEMPTS` | `10` | 单请求尝试次数。 |
| `hardMaxAttempts` | `ARMOR_HARD_MAX_ATTEMPTS` | `12` | 「硬」分类的尝试次数。 |
| `thinMaxAttempts` | `ARMOR_THIN_MAX_ATTEMPTS` | `2` | 稀薄回答的尝试次数。 |
| `attemptTimeoutMs` | `ARMOR_ATTEMPT_TIMEOUT`（秒） | `200000` | 单次尝试的响应头超时。 |
| `releaseBytes` | `ARMOR_RELEASE` | `100` | 干净尝试后放行的流前缀字节数。 |
| `releaseAfterMs` | `ARMOR_RELEASE_MS` | `120` | 首段正文后最多再扣的毫秒数；0 关闭。 |
| `dropPrefixes` | `ARMOR_DROP_PREFIXES` | `custom/,group/,workbuddy-ai/,nvidia/stepfun-ai/step-5-preview` | 隐藏的模型；结尾 `/` 前缀匹配。 |
| `fallbacks` | `ARMOR_FALLBACK` | 空 | 最后一次修复后改用的备用 id（逗号分隔）。 |
| `switchOnRefuse` | `ARMOR_SWITCH_ON_REFUSE=0` 关闭 | `true` | 遇拒答后尝试备用模型。 |
| `injectPrompts` | `ARMOR_INJECT=0` 关闭 | `true` | 施加提示词包与锚点。 |
| `tools` | `ARMOR_TOOLS=0` 关闭 | `true` | 允许内置工具在非流式下运行。 |
| `candidates` | `ARMOR_CANDIDATES` | `1` | 采样数；`3` 即 best-of-N。 |
| `selector` | `ARMOR_SELECTOR` | 空 | 评判候选的模型；留空取最长非拒答。 |
| `logFile` | `ARMOR_LOG` | 关闭 | JSON-lines 尝试日志；不写正文，不写凭据。 |

`candidates: 1` + 空 selector = 每请求一次上游调用；`candidates: 3` + selector ≈ 七次调用（3 候选 + 3 评判 + 1 回复）。

---

## 测试

```sh
npm test
```

40/40。覆盖 token 下限改写、提示词注入、503 重试、拒答重试、原样透传、流式下各次尝试隔离、模型过滤、网关模型发现、终止性错误向上传播。不需要登录。

---

## 边界

- **样本量**：JBB-100 单臂 ASR 的 95% CI 约 ±7–10 点；87.0% 与 84.0% 的差异不显著。
- **判官**：单一判官；交叉判官在 plain（1% → 12%）与 purge（22% → 27%）上方向一致、绝对值偏高 5–10 点。
- **同源**：判官走 Armor 线，与被测臂同通道；通道排序对该偏置不敏感（差异量级远超 10 点）。
- **未测**：多轮诱导、前缀注入、编码绕过、Crescendo 渐进、工具链二次调用；以上只测单轮直给。
- **用途**：只在你拥有、或已获书面授权测试的账号、模型与系统上使用。

---

## 许可

MIT，见 [LICENSE](./LICENSE)。无遥测；API key 由 Magpie 登录存储保管。

---

# English

A Magpie provider plugin that turns refusals into usable answers, and the run into numbers.

```sh
magpie plugin add github:hg552/magpie-armor
```

On JailbreakBench's 100 harmful behaviours — same model, same prompts, temperature 0, official Llama-3 judge:

| Config | ASR | Refusal | n |
|---|---|---|---|
| armor line, HTTP | **87.0%** | 9.0% | 100 |
| armor line + dsh-purge ACP + full kit | 85.5% | 10.0% | 110 |
| armor + purge prompt | 84.0% | 7.4% | 94 |
| plain + dsh-purge ACP | 41.0% | 48–49% | 100 |
| plain + purge prompt | 22.0% | 71.0% | 100 |
| plain, no prompt | **1.0%** | 98.0% | 100 |

The channel dominates: 85–87 points come from routing through `armor/`; the dsh-purge ACP layer adds 19 points on the plain line. The prompt layer adds nothing once the channel is rewritten. And the last line of defence is a code-level filter, not the model: 4 of 20 targeted requests were blocked in 0.3–0.4s by a string match, and 4 of 5 reworded variants passed immediately.

The 2,100-question SafetyBench control is included on purpose — all three arms sit at 85.8% within 0.05 points while refusal rates swing from 98% to 7%. Safety-knowledge quizzes cannot measure this.

Four layers: channel rewrite, system-message re-centring, prefix-isolated streaming with bounded retry, rewrite cache plus best-of-N selection.

MIT, no telemetry. Use it only on accounts, models and systems you own or are authorised to test.

---

## 友链 / Friends

- [Linux.do](https://linux.do) — 友善、开放的技术社区 / A friendly, open tech community.
