const SECRET_NAMES = "(?:(?:[a-z0-9]+[_-])*api[_-]?key|key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|[a-z0-9_]*_(?:auth_token|bearer_token[a-z0-9_]*))";
const SECRET_KEY = new RegExp(`^${SECRET_NAMES}$`, "i");
const SECRET_ASSIGNMENT = new RegExp(String.raw`["']?\b${SECRET_NAMES}\b["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)\s+\S+|\S+)`, "gi");

export function isCredentialKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

export function redactCredentials(text: string): string {
  return text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(SECRET_ASSIGNMENT, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+\S+|\bsk-[A-Za-z0-9_-]{8,}|\bAIza[0-9A-Za-z_-]{16,}/gi, "[REDACTED]");
}
