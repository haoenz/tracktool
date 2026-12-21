import { directOrigins } from "../shared/tile-url.js";
import compress from "@fastify/compress";
import staticFiles from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path, { sep } from "node:path";
import { fileURLToPath } from "node:url";
import { constants } from "node:zlib";
import { ZodError } from "zod";
import { AppError, errorInfo } from "../domain/errors.js";
import { EditError } from "../infrastructure/archive/edit-previews.js";
import { DisplayStore } from "../infrastructure/display-store.js";
import { userDataDir, userStateDir } from "../infrastructure/paths.js";
import { getPublicConfig } from "../services/config.js";
import { createContext } from "../services/context.js";
import type { ConfigStore } from "../services/ports.js";
import { mapRoutes, type MapOptions } from "./maps.js";
import { overviewRoutes } from "./overview.js";
import { workRoutes, type WorkOptions } from "./work.js";
import { publicOrigin, type AccessOptions } from "./access.js";

export async function createApp(options: {
  configStore: ConfigStore;
  envKey?: string;
  token?: string;
  webRoot?: string;
  maps?: MapOptions;
  work?: WorkOptions;
  access?: AccessOptions;
}): Promise<FastifyInstance> {
  const external = publicOrigin(options.access ?? {});
  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: false,
  });
  // Select the expensive profile before the compression plugin builds each route.
  // Dynamic JSON keeps its defaults and overview tiles are already gzip encoded.
  app.addHook("onRoute", (route) => {
    if (
      route.url.startsWith("/tiles/") ||
      route.url.startsWith("/glyphs/") ||
      /^\/assets\/.*\.(js|css)$/.test(route.url)
    ) {
      route.compress = {
        customTypes: /^application\/x-protobuf(?:;|$)/i,
        brotliOptions: { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } },
        encodings: ["br", "zstd", "gzip", "deflate", "identity"],
        syncThreshold: 0,
      };
    }
  });
  await app.register(compress, { global: true, threshold: 1024 });
  const token = options.token ?? randomBytes(32).toString("hex");
  const webRoot =
    options.webRoot ?? fileURLToPath(new URL("../../web/", import.meta.url));
  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    reply.header(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'${["/", "/map"].includes(request.routeOptions.url ?? "") ? " " + directOrigins.join(" ") : ""}; frame-ancestors 'none'`,
    );
    const address = request.raw.socket.localAddress;
    const port = request.raw.socket.localPort;
    const allowed = new Set([`${address}:${port}`]);
    if (address?.startsWith("127.")) allowed.add(`localhost:${port}`);
    const host = request.headers.host;
    // The tunnel preserves Host. Forwarded headers never expand this allowlist.
    const isPublic = external !== undefined && host === external.host;
    if (!host || (!allowed.has(host) && !isPublic))
      throw new AppError(
        "FORBIDDEN",
        "请使用服务器 IP 或已配置的公开地址访问（拒绝未知 Host）",
      );
    const origin = isPublic ? external.origin : `http://${host}`;
    if (request.headers.origin && request.headers.origin !== origin)
      throw new AppError("FORBIDDEN", "拒绝跨站请求");
    if (request.routeOptions.url?.startsWith("/api/")) {
      const supplied = request.headers["x-tracktool-token"];
      if (
        typeof supplied !== "string" ||
        Buffer.byteLength(supplied) !== Buffer.byteLength(token) ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))
      )
        throw new AppError("FORBIDDEN", "本地会话已过期，请刷新页面");
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const info = errorInfo(
      error instanceof ZodError
        ? new AppError(
            "USER_INPUT",
            error.issues.map((i) => i.message).join("；"),
          )
        : error,
    );
    reply
      .code(
        error instanceof EditError
          ? error.status
          : info.code === "FORBIDDEN"
            ? 403
            : info.code === "USER_INPUT"
              ? 400
              : 500,
      )
      .send({ error: info });
  });
  app.get("/api/config", async () => ({
    data: getPublicConfig(
      createContext({ config: await options.configStore.load() }),
      options.envKey,
    ),
  }));
  workRoutes(app, options.configStore, options.envKey, options.work);
  // Unset archive_path falls back to the XDG data location only when an
  // archive actually exists there; otherwise the web shows "not configured".
  const archiveDefault = async () => {
    const configured = String(
      (await options.configStore.load()).archive_path ?? "",
    );
    if (configured) return configured;
    const fallback = path.join(userDataDir(), "archive.sqlite3");
    return existsSync(fallback) ? userDataDir() : "";
  };
  const overviewStatus = overviewRoutes(app, {
    cache: options.maps?.cache,
    archive: async () =>
      options.maps?.initialArchive ??
      options.work?.archive ??
      (await archiveDefault()),
  });
  const display =
    options.maps?.display ??
    new DisplayStore(path.join(userStateDir(), "display.json"));
  mapRoutes(app, token, {
    ...options.maps,
    display,
    archiveDefault,
    configStore: options.configStore,
    overview: overviewStatus.status,
    overviewManifest: overviewStatus.manifest,
  });
  await app.register(staticFiles, {
    root: webRoot,
    prefix: "/",
    wildcard: false,
    index: false,
    setHeaders(reply, filePath) {
      if (/\.(js|css)$/.test(filePath)) reply.header("Vary", "Accept-Encoding");
      if (filePath.includes(`${sep}assets${sep}`))
        reply.header("Cache-Control", "public, max-age=31536000, immutable");
      else if (filePath.endsWith(`${sep}NotoSansCJKsc-Regular.otf`))
        reply.header("Cache-Control", "public, max-age=604800");
      else reply.header("Cache-Control", "public, max-age=0");
    },
  });
  const page = async (showLogout: boolean) =>
    (await readFile(`${webRoot}/index.html`, "utf8"))
      .replace("__TRACKTOOL_TOKEN__", token)
      .replace(
        "</head>",
        `${showLogout ? '<meta name="tracktool-logout" content="/cdn-cgi/access/logout" />' : ""}</head>`,
      );
  for (const route of ["/", "/map"])
    app.get(route, async (request, reply) =>
      reply
        .type("text/html; charset=utf-8")
        .send(
          await page(
            Boolean(
              options.access?.cloudflareAccess &&
              request.headers.host === external?.host,
            ),
          ),
        ),
    );
  app.get("/render", async (_request, reply) =>
    reply
      .type("text/html; charset=utf-8")
      .send(
        (await readFile(`${webRoot}/render.html`, "utf8")).replace(
          "__TRACKTOOL_TOKEN__",
          token,
        ),
      ),
  );
  return app;
}
