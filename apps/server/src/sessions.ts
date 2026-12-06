import { randomBytes, timingSafeEqual } from "node:crypto";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export type SessionRecord<Subject = string> = {
  id: string;
  csrf: string;
  createdAt: number;
  expiresAt: number;
  subject: Subject;
};

export class SessionStore<Subject = string> {
  private readonly sessions = new Map<string, SessionRecord<Subject>>();

  create(subject: Subject): SessionRecord<Subject> {
    this.purge();
    const now = Date.now();
    const record: SessionRecord<Subject> = {
      id: randomBytes(32).toString("hex"),
      csrf: randomBytes(32).toString("hex"),
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      subject,
    };
    this.sessions.set(record.id, record);
    return record;
  }

  get(id: string | undefined): SessionRecord<Subject> | null {
    if (!id) {
      return null;
    }
    const record = this.sessions.get(id);
    if (!record) {
      return null;
    }
    if (record.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return null;
    }
    return record;
  }

  revoke(id: string | undefined): void {
    if (id) {
      this.sessions.delete(id);
    }
  }

  private purge(): void {
    const now = Date.now();
    for (const [id, record] of this.sessions) {
      if (record.expiresAt <= now) {
        this.sessions.delete(id);
      }
    }
  }
}

export function parseCookies(header: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(header) ? header.join("; ") : header ?? "";
  const cookies: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) {
      continue;
    }
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function cookieHeader(
  name: string,
  value: string,
  maxAgeSeconds: number,
  attributes?: { path?: string; sameSite?: "Strict" | "Lax"; secure?: boolean },
): string {
  const path = attributes?.path ?? "/";
  const sameSite = attributes?.sameSite ?? "Strict";
  const secure = attributes?.secure ? "; Secure" : "";
  return `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearCookieHeader(name: string, attributes?: { secure?: boolean }): string {
  return cookieHeader(name, "", 0, attributes);
}

export function csrfEqual(expected: string, provided: string | undefined): boolean {
  if (!provided) {
    return false;
  }
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
