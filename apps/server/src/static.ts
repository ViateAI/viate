import { createReadStream } from "node:fs";
import { access, constants, stat } from "node:fs/promises";
import { extname, join, normalize, relative, resolve, sep } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { WebAuth } from "./web-auth.js";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export async function registerAdminStatic(app: FastifyInstance, distDir: string | null, webAuth: WebAuth | null): Promise<void> {
  if (!distDir) {
    return;
  }
  try {
    await access(join(distDir, "index.html"), constants.R_OK);
  } catch {
    app.log.warn({ distDir }, "admin UI dist not found");
    return;
  }

  const index = join(distDir, "index.html");
  app.get("/", async (request, reply) => redirectToPortal(request, reply));
  app.get("/login", async (_request, reply) => sendFile(reply, index));
  app.get("/portal", async (_request, reply) => sendFile(reply, index));
  app.get("/portal/*", async (_request, reply) => sendFile(reply, index));

  const assetDir = join(distDir, "assets");
  app.get<{ Params: { "*": string } }>("/admin/assets/*", async (request, reply) => {
    const candidate = resolve(assetDir, request.params["*"]);
    if (!isInside(assetDir, candidate)) return reply.code(404).send();
    const info = await stat(candidate).catch(() => null);
    if (!info?.isFile()) return reply.code(404).send();
    return sendFile(reply, candidate);
  });

  const adminPage = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!webAuth?.identify(request)?.canAdmin) {
      return reply.header("cache-control", "no-store").redirect(`/login?next=${encodeURIComponent(request.url)}`);
    }
    return sendFile(reply, index);
  };
  app.get("/admin", adminPage);
  app.get("/admin/*", adminPage);
}

function redirectToPortal(request: FastifyRequest, reply: FastifyReply) {
  const queryIndex = request.url.indexOf("?");
  const query = queryIndex === -1 ? "" : request.url.slice(queryIndex);
  return reply.code(302).header("location", `/portal${query}`).send();
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !normalize(rel).startsWith(`..${sep}`));
}

function sendFile(reply: FastifyReply, path: string) {
  const type = CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  reply.header("content-type", type);
  reply.header("cache-control", path.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable");
  return reply.send(createReadStream(path));
}
