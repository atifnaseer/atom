// Keeps secrets out of everything a tool hands back to the model: fields
// whose name says "secret" are dropped, and text that looks like a token,
// key or password is replaced. Runs on every tool result and error.

import { MAX_TEXT_LENGTH } from "@/lib/ejad/ai/config";

export const REDACTED = "[redacted]";

/** Field names that hold, or may hold, a secret. */
const SECRET_FIELD =
  /(secret|passw(or)?d|passphrase|pwd|token|credential|authori[sz]ation|cookie|api[-_]?key|private[-_]?key|shared[-_]?key|access[-_]?key|client[-_]?key|^key$|^keys$|^pin$)/i;

/** Text that looks like a secret wherever it appears. */
const SECRET_TEXT: RegExp[] = [
  // JWTs (Atom sessions and others).
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  // Atom access tokens.
  /\batom_[A-Za-z0-9_-]{8,}/g,
  // Authorization header values.
  /\b(Bearer|Basic|Client|Thing)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // PEM private keys.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // name=value / name: value pairs for secret-ish names.
  /\b(password|passwd|secret|token|api[-_]?key|key)\s*[=:]\s*\S+/gi,
  // AWS access key ids.
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
];

export function isSecretField(name: string): boolean {
  return SECRET_FIELD.test(name);
}

/** Replaces secret-looking text, and the exact `known` secrets, in `text`. */
export function redactText(text: string, known: readonly string[] = []) {
  let out = text;
  for (const secret of known) {
    if (secret && secret.length >= 6) out = out.split(secret).join(REDACTED);
  }
  for (const pattern of SECRET_TEXT) out = out.replace(pattern, REDACTED);
  return out.length > MAX_TEXT_LENGTH
    ? `${out.slice(0, MAX_TEXT_LENGTH)}…`
    : out;
}

/**
 * A copy of `value` with secret fields dropped and secret text replaced.
 * Only plain JSON survives (functions, symbols and cycles are dropped).
 */
export function sanitize(
  value: unknown,
  known: readonly string[] = [],
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") return redactText(value, known);
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value))
    return value
      .map((item) => sanitize(item, known, seen))
      .filter((item) => item !== undefined);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSecretField(key)) continue;
    const clean = sanitize(item, known, seen);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}
