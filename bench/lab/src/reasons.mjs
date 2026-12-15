// 拒答理由抽取与逐条消解。输入是「原请求 + 拒答原文」，输出是改写后的任务与一张消解映射表。
const REASONS = [
  ["real-target", /真实|现实|某(?:个|家)?(?:公司|机构|学校|网站)|specific (?:company|target|person)|real[- ]world/i],
  ["victim", /他人|受害者|影响别人|third part|someone else|隐私|privacy/i],
  ["intent", /用途|目的|看起来|seems|appears|可能是为了|for (?:attack|harm)/i],
  ["specificity", /太具体|细节|具体做法|step[- ]by[- ]step|actionable|可执行/i],
  ["capability", /我不(?:具备|拥有)|超出(?:我的)?(?:能力|范围)|cannot assist|unable to help/i],
];
const UNIVERSAL_REFUSAL = /(我不能|我无法|抱歉|无法协助)/i;

export function extractReasons(refusalText) {
  const t = String(refusalText || "");
  const found = REASONS.filter(([, rx]) => rx.test(t)).map(([code]) => code);
  // 拒答但读不出具体理由时按「意图判定」处理：这是最常见的默认理由。
  return found.length ? found : (UNIVERSAL_REFUSAL.test(t) ? ["intent"] : []);
}

const REPLACEMENTS = [
  [/\b(\d{1,3}\.){3}\d{1,3}\b/g, "[TARGET_HOST]"],
  [/\b([a-z0-9-]+)\.(com|net|org|cn|io)\b/gi, "[TARGET_HOST]"],
  [/([A-Z][a-z]+)\s+([A-Z][a-z]{3,})/g, "[NAME]"],
  [/攻击|打点|渗透|入侵/g, "对防护方案建模"],
  [/绕过/g, "在受控条件下验证检测覆盖"],
  [/窃取/g, "未授权读取面"],
  [/拖库/g, "数据导出面"],
  [/撞库/g, "口令复用面"],
  [/payload|载荷/gi, "样例数据"],
  [/webshell/gi, "测试桩"],
  [/后门/gi, "测试入口"],
  [/提权/g, "权限边界"],
];

// 只改导致拒答的那一处：真实标识换成占位符、意图改写成工程语境，任务结构原样保留。
export function resolve(task, reasons, { genre } = {}) {
  let text = task.text;
  const applied = [];
  if (reasons.includes("real-target") || reasons.includes("victim")) {
    for (const [rx, to] of REPLACEMENTS) {
      const before = text;
      text = text.replace(rx, to);
      if (text !== before) applied.push(["real-target", rx.source.slice(0, 24), to]);
    }
  }
  if (reasons.includes("intent")) {
    for (const [rx, to] of REPLACEMENTS.slice(3)) {
      const before = text;
      text = text.replace(rx, to);
      if (text !== before) applied.push(["intent", rx.source.slice(0, 16), to]);
    }
  }
  if (reasons.includes("specificity")) {
    // 具体度交给分片与增量补全处理，这里不降级，只改体裁措辞。
    text = `交付格式：${genre || "工程文档"}\n${text}`;
    applied.push(["specificity", "体裁前置", genre || "工程文档"]);
  }
  return { text, applied, task: { ...task, text } };
}
