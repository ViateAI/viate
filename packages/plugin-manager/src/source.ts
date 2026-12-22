export type PackageArgKind = "source" | "name";

const NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

export function assertSafePackageArg(value: string, kind: PackageArgKind): string {
  if (typeof value !== "string") {
    throw new Error(`${kind} is required`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${kind} is required`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${kind} must not start with "-"`);
  }
  if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    throw new Error(`invalid ${kind}`);
  }
  if (kind === "name" && !NAME_PATTERN.test(trimmed)) {
    throw new Error("invalid plugin name");
  }
  return trimmed;
}

const GENERIC_HTTP_USERNAMES = new Set([
  "git",
  "x-access-token",
  "oauth2",
  "x-token-auth",
  "token",
  "user",
  "admin",
  "anonymous",
]);

export function redactSource(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) {
    return trimmed;
  }

  const hasGitPrefix = /^git\+/i.test(trimmed);
  const gitPrefix = hasGitPrefix ? "git+" : "";
  const rest = hasGitPrefix ? trimmed.slice(4) : trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rest)) {
    return trimmed.replace(/\/\/[^/?#]*@/g, "//");
  }

  try {
    const url = new URL(rest);
    if (url.protocol === "ssh:") {
      url.password = "";
    } else {
      url.username = "";
      url.password = "";
    }
    url.search = "";
    url.hash = "";
    return `${gitPrefix}${url.toString()}`;
  } catch {
    return trimmed.replace(/\/\/[^/?#]*@/g, "//").replace(/[?#].*$/, "");
  }
}

export function extractSourceSecrets(source: string): string[] {
  const trimmed = source.trim();
  const rest = /^git\+/i.test(trimmed) ? trimmed.slice(4) : trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rest)) {
    return [];
  }
  const secrets = new Set<string>();
  try {
    const url = new URL(rest);
    const addSecret = (value: string) => {
      if (!value || value.length < 4) {
        return;
      }
      secrets.add(value);
      try {
        const decoded = decodeURIComponent(value);
        if (decoded && decoded.length >= 4) {
          secrets.add(decoded);
        }
      } catch {
        // Ignore malformed percent-encoding.
      }
    };
    if (url.password) {
      addSecret(url.password);
    }
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username &&
      url.username.length >= 6 &&
      !GENERIC_HTTP_USERNAMES.has(url.username.toLowerCase()) &&
      (!url.password || /^x-oauth-basic$/i.test(url.password))
    ) {
      addSecret(url.username);
    }
    for (const [key, value] of url.searchParams.entries()) {
      if (/^(?:token|access_token|key|password|secret|auth)$/i.test(key)) {
        addSecret(value);
      }
    }
  } catch {
    // Ignore malformed URLs.
  }
  return [...secrets];
}

export function redactInstallerOutput(text: string, extraSecrets: readonly string[] = []): string {
  let out = text
    .replace(/\/\/[^/?#\s'"<>]*@/g, "//")
    .replace(/([?&](?:token|access_token|key|password|secret|auth)=)[^&\s'"<>]+/gi, "$1[redacted]")
    .replace(/\b(x-access-token|oauth2):[^\s@/'"]+/gi, "$1:[redacted]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g, "[redacted]")
    .replace(/\b(?:glpat|gldt|glrt|glcbt)-[A-Za-z0-9._-]{8,}\b/g, "[redacted]")
    .replace(/\b(?:sk-|npm_|github_pat_)[A-Za-z0-9._-]{8,}\b/g, "[redacted]");
  for (const secret of extraSecrets) {
    if (secret.length >= 4) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}
