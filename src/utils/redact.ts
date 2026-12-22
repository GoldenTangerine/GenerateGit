/**
 * 敏感信息脱敏工具
 * @author sm
 */

// 需与 package.json 中 redactPatterns 的默认值保持一致；统一以 gi 标志执行
export const DEFAULT_REDACT_PATTERNS = [
  // 私钥（含 PKCS8 / PGP），不允许跨越文件边界匹配
  '-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:(?!\\ndiff --git )[\\s\\S])*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----',
  // 常见平台的密钥与令牌
  '(?<![A-Za-z0-9])sk-(?:(?:proj|svcacct|admin|ant|or)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{16,})',
  'gh[pousr]_[A-Za-z0-9]{36,}',
  'github_pat_[A-Za-z0-9_]{22,}',
  'glpat-[A-Za-z0-9_-]{20,}',
  'xox[baprs]-[A-Za-z0-9-]{10,}',
  '(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])',
  'AIza[A-Za-z0-9_-]{35}',
  'eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+',
  // 带引号的赋值，如 "apiKey": "xxx"、password = 'xxx'，仅替换值
  '(?<=(?:(?:api|access|secret|private|client|auth)[_-]?(?:key|secret|token)|password|passwd|secret|token)["\']?\\s{0,4}[:=]\\s{0,4})["\'][!#-&(-~]{8,}["\']',
  // 不带引号的长密钥，要求同时包含数字，避免误伤普通代码
  '(?<=(?:(?:api|access|secret|private|client|auth|token)[_-]?(?:key|secret|token)|password|passwd|secret|token)\\s{0,4}[:=]\\s{0,4})(?=[A-Za-z_+/=-]*\\d)[A-Za-z0-9_+/=-]{16,}',
  // .env 风格的整行赋值，如 DB_PASSWORD=xxx
  '(?<=(?:^|\\n)[+\\- ]?(?:export )?[A-Za-z0-9_]{0,64}(?:password|passwd|secret|token|api_?key|access_?key|private_?key)=)[^\\s]+',
  // 连接串中的密码，如 mysql://user:xxx@host
  '(?<=://[^\\s:/@]{0,64}:)[^\\s/@]+(?=@)'
];

export function redactSensitiveText(text: string, patterns: string[]): {
  text: string;
  invalidPatterns: string[];
} {
  let redacted = text;
  const invalidPatterns: string[] = [];

  for (const pattern of patterns) {
    if (!pattern) {
      continue;
    }
    try {
      const regex = new RegExp(pattern, 'gi');
      redacted = redacted.replace(regex, '<redacted>');
    } catch {
      invalidPatterns.push(pattern);
    }
  }

  return { text: redacted, invalidPatterns };
}
