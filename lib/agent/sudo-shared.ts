/** The browser shows and signs these exact fields. No shell or terminal re-parses the approval. */
export interface SudoChallenge {
  version: 1;
  id: string;
  hostId: string;
  agentId: string;
  command: string;
  reason: string;
  expiresAt: number;
}

/** Fixed order, domain and target. The verifier reads this signed string directly. */
export function sudoPayload(challenge: SudoChallenge): string {
  const { version, id, hostId, agentId, command, reason, expiresAt } = challenge;
  return JSON.stringify(["capydesk-sudo-root", version, id, hostId, agentId, command, reason, expiresAt]);
}

export function validateSudoInput(command: unknown, reason: unknown): string | null {
  if (typeof command !== "string" || !command.trim() || command.length > 32_768) {
    return "请提供完整的 sudo 命令，最长 32768 个字符。";
  }
  if (typeof reason !== "string" || !reason.trim() || reason.length > 500) {
    return "请说明需要管理员权限的原因，最长 500 个字符。";
  }
  // Allow line breaks and tabs in Bash. Reject invisible direction controls, terminal
  // escapes and lone surrogates that could make the displayed and executed text differ.
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(command.replace(/[\n\t]/g, "") + reason)) {
    return "sudo 命令或原因含有无法安全显示的控制字符。";
  }
  return null;
}
