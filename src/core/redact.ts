const EXACT_KEYS = new Set(["key", "token", "secret", "password", "authorization", "hf_token", "api_key", "api-key", "apikey",
  "access_token", "access-token", "accesstoken", "refresh_token", "refresh-token", "refreshtoken"]);

export function isCredentialKey(key: string): boolean {
  const s = key.toLowerCase();
  if (EXACT_KEYS.has(s)) return true;
  if (!/^[a-z0-9_-]+$/.test(s)) return false;
  return /[-_]api[_-]?key$/.test(s) || (!s.includes("-") && !s.endsWith("_file") && (s.includes("_bearer_token")
    || /_(?:secret(?:_key|_access_key)?|access_key_id|password|(?:oauth|session|github|authorization|auth|access|refresh|api)_token)$/.test(s)));
}

function redactAssignments(text: string): string {
  const tokens = /\w[\w-]*/g, separator = /\s*[:=]/y;
  // A quoted branch has disjoint escape/literal alternatives. Even a failed
  // scan cannot pass another same-quote RHS opener: preceded by a separator
  // or whitespace (never a backslash), that opener would close this value.
  const value = /\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)\s+\S+|\S+)/iy;
  const parts: string[] = [];
  let copied = 0, token: RegExpExecArray | null;
  while ((token = tokens.exec(text)) !== null) {
    const key = token[0];
    // A trailing dash separates the last word character from any delimiter.
    // Never retry shorter suffixes of a run that wasn't an assignment.
    if (key.endsWith("-")) continue;
    let start = token.index;
    const quote = text[start - 1];
    const quoted = start > copied && (quote === '"' || quote === "'") && text[tokens.lastIndex] === quote;
    separator.lastIndex = tokens.lastIndex + (quoted ? 1 : 0);
    if (!separator.test(text)) continue;
    tokens.lastIndex = separator.lastIndex; // Non-secret RHS may itself contain assignments.
    if (isCredentialKey(key)) {
      if (quoted) start--;
    } else {
      if (quoted) continue;
      const dash = key.lastIndexOf("-");
      if (dash < 0) continue;
      const compound = /-(access-token|refresh-token)$/i.exec(key);
      if (compound) start += compound.index + 1;
      else if (isCredentialKey(key.slice(dash + 1))) start += dash + 1;
      else continue;
    }

    value.lastIndex = tokens.lastIndex;
    if (!value.test(text)) continue;
    parts.push(text.slice(copied, start), "[REDACTED]");
    tokens.lastIndex = copied = value.lastIndex;
  }
  return parts.length ? parts.join("") + text.slice(copied) : text;
}

export function redactCredentials(text: string): string {
  const urls = text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");
  return redactAssignments(urls).replace(/\b(?:Bearer|Basic)\s+\S+|\bsk-[A-Za-z0-9_-]{8,}|\bAIza[0-9A-Za-z_-]{16,}/gi, "[REDACTED]");
}
