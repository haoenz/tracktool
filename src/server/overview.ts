import { batchLimit, type GeometryCatalog } from "../shared/packed.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import path from "node:path";
import os from "node:os";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { AppError } from "../domain/errors.js";
import { LruStore } from "../domain/lru.js";
import { OVERVIEW_TILING } from "../domain/overview.js";
import { databasePath } from "../infrastructure/archive/database.js";
import { OverviewService } from "../infrastructure/overview/service.js";
import { LIMITS } from "../infrastructure/overview/types.js";
import { digest } from "../infrastructure/overview/files.js";
import { sendCachedMapResource } from "./map-cache.js";
import {
  OverviewCrs,
  OverviewVersion,
  type OverviewEntry,
  type OverviewStatus,
} from "../shared/overview.js";
import { filterOverview } from "../shared/overview-query.js";
export function overviewRoutes(
  app: FastifyInstance,
  options: { archive: () => Promise<string>; cache?: string },
) {
  let current: { source: string; service: OverviewService } | undefined;
  const lists = new LruStore<string, OverviewEntry[]>(
    8,
    2 * LIMITS.entries,
    (rows) => rows.length,
  );
  let gate: Promise<unknown> = Promise.resolve();
  const get = () => {
    const p = gate.then(async () => {
      const configured = await options.archive();
      const source = configured
        ? await realpath(databasePath(configured)).catch(() => {
            throw new AppError(
              "USER_INPUT",
              "后台配置的轨迹库不存在或无法读取",
            );
          })
        : "";
      if (current?.source !== source) {
        await current?.service.close();
        current = undefined;
        lists.clear();
        if (source)
          current = {
            source,
            service: new OverviewService(
              source,
              path.join(
                options.cache ??
                  path.join(os.homedir(), ".cache/tracktool/maps"),
                "overview-v1",
                digest(source),
              ),
            ),
          };
      }
      return current?.service;
    });
    gate = p.catch(() => {});
    return p;
  };
  const required = async () => {
    const service = await get();
    if (!service) throw new AppError("USER_INPUT", "后台尚未配置轨迹库");
    return service;
  };
  const signal = (request: FastifyRequest, reply: FastifyReply) => {
    const controller = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    request.raw.once("aborted", () => controller.abort());
    return controller.signal;
  };
  const crsQuery = z.object({ crs: OverviewCrs.default("wgs84") }).strict();
  app.get("/api/overview", async (request) => {
    const { crs } = crsQuery.parse(request.query),
      service = await get();
    return service
      ? service.status(crs)
      : {
          state: "unconfigured",
          crs,
          version: null,
          updating: false,
          maxZoom: OVERVIEW_TILING.maxZoom,
        };
  });
  app.post("/api/overview/retry", async (request) => {
    const { crs } = crsQuery.parse(request.query);
    return (await required()).retry(crs);
  });
  app.get("/api/overview/catalog", async (request) => {
    const { version, base } = z
      .object({ version: OverviewVersion, base: OverviewVersion.optional() })
      .strict()
      .parse(request.query);
    const service = await required();
    const { archiveId, revision, crs, entries, fragments } =
      await service.manifest(version);
    const cached = base && service.cache.manifests.get(base);
    const reuse =
      cached &&
      cached.archiveId === archiveId &&
      cached.revision === revision &&
      cached.crs !== crs &&
      cached.entries.length === entries.length &&
      cached.entries.every((row, i) => {
        const entry = entries[i]!;
        return (
          entry.id === row.id &&
          entry.sha256 === row.sha256 &&
          entry.display_key === row.display_key &&
          row.error === entry.error
        );
      });
    const catalog = {
      version,
      archiveId,
      crs,
      fragments: Object.fromEntries(
        Object.entries(fragments).map(([id, { visible, tunnels }]) => [
          id,
          { visible, tunnels },
        ]),
      ),
    };
    return reuse
      ? { ...catalog, base }
      : ({ ...catalog, entries } satisfies GeometryCatalog);
  });
  app.post(
    "/api/overview/samples",
    { compress: false },
    async (request, reply) => {
      const { version, ids, index } = z
        .object({
          version: OverviewVersion,
          ids: z
            .array(z.string().min(1).max(200))
            .min(1)
            .max(batchLimit)
            .refine((ids) => new Set(ids).size === ids.length),
          index: z.boolean().default(false),
        })
        .strict()
        .parse(request.body);
      const result = await (
        await required()
      ).samples(version, ids, index, signal(request, reply));
      return result instanceof Uint8Array
        ? reply.type("application/octet-stream").send(Buffer.from(result))
        : result;
    },
  );
  app.post(
    "/api/overview/packed",
    { compress: false },
    async (request, reply) => {
      const { version, ids } = z
        .object({
          version: OverviewVersion,
          ids: z
            .array(z.string().min(1).max(200))
            .min(1)
            .max(batchLimit)
            .refine((ids) => new Set(ids).size === ids.length),
        })
        .strict()
        .parse(request.body);
      const bytes = await (
        await required()
      ).packed(version, ids, signal(request, reply));
      return reply.type("application/octet-stream").send(Buffer.from(bytes));
    },
  );
  app.get("/api/overview/entries", async (request) => {
    const query = z
      .object({
        version: OverviewVersion,
        offset: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        from: z
          .string()
          .regex(/^$|^\d{4}-\d{2}-\d{2}$/)
          .default(""),
        to: z
          .string()
          .regex(/^$|^\d{4}-\d{2}-\d{2}$/)
          .default(""),
        sort: z.enum(["date-desc", "date-asc", "name"]).default("date-desc"),
        q: z.string().max(200).default(""),
        kind: z.string().max(200).default("all"),
        kinds: z
          .preprocess(
            (value) => {
              if (typeof value !== "string") return value;
              try {
                return JSON.parse(value);
              } catch {
                return value;
              }
            },
            z.array(z.string().max(200)).max(100),
          )
          .optional(),
        ids: z
          .string()
          .max(20100)
          .optional()
          .refine(
            (v) => !v || v.split(",").length <= 100,
            "最多查询 100 个条目",
          ),
      })
      .strict()
      .parse(request.query);
    const m = await (await required()).manifest(query.version);
    const { offset, limit, ...filters } = query;
    const key = JSON.stringify(filters);
    let rows = lists.get(key);
    if (!rows) {
      rows = filterOverview(
        m.entries,
        query,
        query.ids ? new Set(query.ids.split(",")) : undefined,
      );
      lists.set(key, rows);
    }
    return {
      version: m.version,
      total: rows.length,
      entries: rows.slice(offset, offset + limit),
    };
  });
  app.post(
    "/api/overview/selection-bounds",
    { bodyLimit: 16 * 1024 * 1024 },
    async (request) => {
      const ids = z.array(z.string().min(1).max(200)).max(50_000);
      const body = z
        .object({
          version: OverviewVersion,
          ids: ids.optional(),
          showTunnels: z.boolean().default(true),
          compact: z.boolean().optional(),
        })
        .strict()
        .parse(request.body);
      const service = await required();
      if (body.compact && !body.ids && body.showTunnels) {
        const { bounds, summary } = await service.manifest(body.version);
        return { bounds, count: summary.valid };
      }
      const result = await service.selectionBounds(
        body.version,
        body.ids,
        body.showTunnels,
      );
      return body.compact
        ? {
            bounds: result.bounds,
            count: result.ids.length,
            ...(body.ids ? { ids: result.ids } : {}),
          }
        : result;
    },
  );
  app.get("/api/overview/entries/:id/current", async (request, reply) => {
    const { id } = z
      .object({ id: z.string().min(1).max(200) })
      .parse(request.params);
    z.object({}).strict().parse(request.query);
    reply.header("Cache-Control", "no-store");
    return (await required()).currentDetail(id, signal(request, reply));
  });
  app.get("/api/overview/entries/:id/geometry", async (request, reply) => {
    const { id } = z
      .object({ id: z.string().min(1).max(200) })
      .parse(request.params);
    const { version } = z
      .object({ version: OverviewVersion })
      .strict()
      .parse(request.query);
    return (await required()).detail(version, id, signal(request, reply));
  });
  app.get(
    "/api/overview/tiles/:version/:z/:x/:y.pbf",
    async (request, reply) => {
      const p = z
        .object({
          version: OverviewVersion,
          z: z.coerce.number().int().min(0).max(18),
          x: z.coerce.number().int().min(0),
          y: z.coerce.number().int().min(0),
        })
        .parse(request.params);
      z.object({}).strict().parse(request.query);
      if (p.x >= 2 ** p.z || p.y >= 2 ** p.z)
        throw new AppError("USER_INPUT", "无效瓦片坐标");
      const bytes = await (
        await required()
      ).tile(p.version, p.z, p.x, p.y, signal(request, reply));
      reply
        .type("application/vnd.mapbox-vector-tile")
        .header("Content-Encoding", "gzip");
      return sendCachedMapResource(request, reply, bytes, true);
    },
  );
  app.addHook("onClose", async () => {
    await gate;
    await current?.service.close();
  });
  const status = async (crs: OverviewCrs): Promise<OverviewStatus> => {
    const service = await get();
    return (
      service?.status(crs) ?? {
        state: "unconfigured",
        crs,
        version: null,
        updating: false,
        maxZoom: OVERVIEW_TILING.maxZoom,
      }
    );
  };
  return {
    status,
    manifest: async (version: string) => (await required()).manifest(version),
  };
}
