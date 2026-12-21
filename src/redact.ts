/** Removes secrets from a value before it is written anywhere. */
export type Redact = <T>(value: T) => T;

const HIDDEN = "[redacted]";
const MIN_SECRET_LENGTH = 8;

const TOKEN_SHAPES: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_\w{20,}/g,
  /\bsk-[\w-]{20,}/g,
  /\bsq[uap]_[0-9a-f]{40}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[\w-]{10,}/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /(?<=:\/\/)[^\s/:@]+:[^\s/@]+(?=@)/g,
];

/** The usual token variables. Their values are hidden everywhere the night writes, when set. */
export const TOKEN_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN", "SONAR_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] as const;

/** The values of the token variables that are set and long enough to hide safely. */
export function envSecrets(env: Readonly<Record<string, string | undefined>>): string[] {
  return TOKEN_VARIABLES.map((variable) => env[variable]?.trim()).filter((value): value is string => value !== undefined && value.length >= MIN_SECRET_LENGTH);
}

/** Works on the values, not on the JSON text, so escaping cannot hide a secret. */
export function createRedactor(secrets: readonly (string | undefined)[]): Redact {
  const known = secrets.filter((secret): secret is string => secret !== undefined && secret !== "");
  if (known.some((secret) => secret.length < MIN_SECRET_LENGTH)) {
    throw new Error(`A secret shorter than ${MIN_SECRET_LENGTH} characters cannot be hidden safely`);
  }
  const exact = [...new Set(known.flatMap((secret) => [secret, encodeURIComponent(secret)]))].sort((a, b) => b.length - a.length);
  const clean = (text: string): string => {
    const withoutKnown = exact.reduce((rest, secret) => rest.replaceAll(secret, HIDDEN), text);
    return TOKEN_SHAPES.reduce((rest, shape) => rest.replace(shape, HIDDEN), withoutKnown);
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [clean(key), walk(entry)]));
    }
    return value;
  };
  return <T>(value: T): T => walk(value) as T;
}
