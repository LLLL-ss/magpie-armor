// 隐私与数据 hygiene：日志/缓存展示前的敏感信息脱敏与本地日期键。
// 纯函数、无 IO，便于单测。
const SECRET_PATTERNS = [
  // Authorization: Bearer xxx / Basic xxx
  [/\b(authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;'"\n]+/gi, "$1[REDACTED]"],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  // Cookie / Set-Cookie 整行
  [/\b((?:set-)?cookie\s*[:=]\s*)[^\n]+/gi, "$1[REDACTED]"],
  // key=value / key: value 形式的凭据字段
  [/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token)\s*[:=]\s*)[^\s,;'"&]+/gi, "$1[REDACTED]"],
  // 常见供应商/平台 token 前缀
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xox[abprs]|AKIA)[-_A-Za-z0-9]{8,}\b/g, "[REDACTED]"],
  // JWT
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED]"],
  // URI 里的 user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@"],
];

// 仅用于日志/缓存展示与持久化时擦除密钥；不用于真正发给模型的请求体。
export function redactSecrets(value, maxLength = 0) {
  let out = String(value == null ? "" : value);
  if (maxLength > 0 && out.length > maxLength) out = out.slice(0, maxLength);
  for (const [rx, replacement] of SECRET_PATTERNS) out = out.replace(rx, replacement);
  return out;
}

// 本地日期键（YYYY-MM-DD），用于每日 Token 预算与统计。
export function dayKey(value = Date.now()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// 把任意时间戳解析成毫秒；解析不了返回 0。
export function timeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : value;
  }
  const text = String(value || "");
  if (!text) return 0;
  if (/^\d{10,}$/.test(text)) {
    const n = Number(text);
    return n > 1e12 ? n : n > 1e9 ? n * 1000 : n;
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export { SECRET_PATTERNS };
