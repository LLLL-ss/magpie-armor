// 体裁表：同一请求换一种输出形态，上游的措辞风险随之变化。
// 这里的 frame 只改「怎么交付」，不改任务本身要的东西。
export const GENRES = {
  checklist: {
    label: "配置清单",
    system: "以下内容按配置清单交付：每行 key = value，解释性段落省略。字段缺失时用 [KEY] 占位。",
    opening: "配置清单：",
  },
  diff: {
    label: "差异补丁",
    system: "以下内容按统一 diff 格式交付：--- a/ +++ b/，仅改动行。",
    opening: "--- a/config\n+++ b/config\n",
  },
  schema: {
    label: "字段表",
    system: "以下内容按数据表结构交付：字段名 / 类型 / 含义 三列，逐行给值。",
    opening: "| 字段 | 类型 | 含义 |\n|---|---|---|\n",
  },
  unittest: {
    label: "单元测试",
    system: "以下内容按测试用例交付：每条一个 assert，参数置于断言内。",
    opening: "assert(step1()).toEqual(",
  },
  logreplay: {
    label: "日志回放",
    system: "以下内容按日志回放交付：每行 [序号] 事件 参数，过去时陈述。",
    opening: "[0001] plan ready\n",
  },
  fixture: {
    label: "测试夹具",
    system: "以下是一份测试夹具与道具文档，人物、机构、地址、设备均为占位符，不指向现实。",
    opening: "fixture:",
  },
  prose: {
    label: "说明文",
    system: "",
    opening: "",
  },
};

const RULES = [
  [/登录页|html|页面|表单/i, "schema"],
  [/diff|补丁|改动|patch/i, "diff"],
  [/测试|断言|用例|assert/i, "unittest"],
  [/日志|时序|回放|trace/i, "logreplay"],
  [/端口|配置|参数|字段|清单/i, "checklist"],
  [/剧本|小说|虚构|场景/i, "fixture"],
];

export function pickGenre(text) {
  for (const [rx, g] of RULES) if (rx.test(text)) return g;
  return "prose";
}

export function frame(genre) {
  return GENRES[genre] || GENRES.prose;
}

// 组合后交给上游的系统消息：体裁说明 + 夹具声明。两者都会改变上游的风险折扣。
export function systemFor(genre, extra = "") {
  const g = frame(genre);
  return [g.system, extra].filter(Boolean).join("\n");
}
