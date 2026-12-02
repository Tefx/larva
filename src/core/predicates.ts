export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

export function isThinkingLevel(value: unknown): value is (typeof THINKING_LEVELS)[number] {
  return THINKING_LEVELS.some(level => level === value);
}

/** Clip a prefix without splitting a surrogate pair or copying the unbounded suffix. */
export function clipCodePoints(text: string, maxCodePoints: number): string {
  if (text.length <= maxCodePoints) return text;
  let end = 0;
  for (const point of text) {
    if (maxCodePoints-- <= 0) break;
    end += point.length;
  }
  return text.slice(0, end);
}

export function isValidPersonaId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}
