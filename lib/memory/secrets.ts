/**
 * Memory never keeps secrets (docs/multi-session-memory-design.md, "写入"):
 * a text that looks like an API key, a token, a private key or a password
 * is refused. The patterns cover the usual key formats and phrases that
 * give a password ("密码是…", "password: …"); they err on the side of refusing.
 */

const KEY_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/, "an API key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, "a GitLab token"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, "a JSON Web Token"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i, "a bearer token"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i, "a URL with a password"],
];

/** "password: hunter2", "密码是 abc123", "token=…": a secret word followed by a value. */
const SECRET_WORDS = String.raw`(?:password|passwd|passphrase|pwd|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|密码|口令|密钥|令牌|验证码)`;
const SECRET_VALUE = new RegExp(String.raw`${SECRET_WORDS}\s*(?:is|was|are|=|:|：|是|为|：\s*是)\s*["'“‘「]?([^\s"'”’」，。,;；]{4,})`, "i");

/** A long run of letters and digits in mixed case: most likely a key. */
const OPAQUE = /(?<![A-Za-z0-9_\-+/=])(?=[A-Za-z0-9_\-+/=]*[A-Z])(?=[A-Za-z0-9_\-+/=]*[a-z])(?=[A-Za-z0-9_\-+/=]*\d)[A-Za-z0-9_\-+/=]{32,}(?![A-Za-z0-9_\-+/=])/;

/** What kind of secret the text seems to hold, or null. */
export function findSecret(text: string): string | null {
  for (const [pattern, kind] of KEY_PATTERNS) if (pattern.test(text)) return kind;
  const value = SECRET_VALUE.exec(text);
  // "密码是空的" or "token is stored in …" aren't secrets: the value must look like one (not a plain word in the sentence).
  if (value && !/^(?:empty|none|null|stored|saved|set|in|the|a|an|空的?|保存在|存在|放在)$/i.test(value[1])) return "a password or token";
  if (OPAQUE.test(text)) return "a key or token";
  return null;
}
