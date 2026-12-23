import { MAX_PROFILE_PIXELS } from "../../shared/speed-chart.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { GeometryResponses } from "./geometry.js";
import { ArchiveRefSchema } from "../../shared/archive-actions.js";
import {
  DriftOptionsSchema,
  GAP_DETECTION_THRESHOLDS,
} from "../../shared/track-edit.js";
import { detectTrackSegment } from "../../services/track-detection.js";
import {
  tagDigest,
  detectionMeta,
} from "../../infrastructure/archive/track-queries.js";
import {
  readSignal,
  id,
  entryParams,
  type TrackRouteContext,
} from "./context.js";

export function analysisRoutes(
  app: FastifyInstance,
  { get, archive, analysisWorkers, analysisCache }: TrackRouteContext,
) {
  const geometry = new GeometryResponses(archive, analysisWorkers);
  app.get("/api/tracks/:entryId/analysis", async (req, reply) => {
    const { entryId } = entryParams.parse(req.params);
    const base = z
      .object({
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        source: z.enum(["auto", "derived"]).default("auto"),
      })
      .strict();
    const query = base
      .or(
        base.extend({
          axis: z.enum(["time", "distance"]),
          pixels: z.coerce.number().int().min(1).max(MAX_PROFILE_PIXELS),
        }),
      )
      .parse(req.query);
    const { sha256 } = query;
    const signal = readSignal(reply);
    const result = await analysisCache.get(
      (await get()).file,
      entryId,
      sha256,
      signal,
      "axis" in query ? { axis: query.axis, pixels: query.pixels } : undefined,
      query.source,
    );
    return reply.header("Cache-Control", "no-store").send(result);
  });
  app.get("/api/tracks/:entryId/tag", async (req, reply) => {
    const signal = readSignal(reply);
    const { entryId } = entryParams.parse(req.params);
    const { version_id } = z.object({ version_id: id }).parse(req.query),
      { file } = await get(),
      digest = tagDigest(file, entryId, version_id);
    const input = await archive.readObject(file, digest, signal);
    return {
      tag: (await analysisWorkers.run(input, { kind: "content" }, signal))
        .content!.tag,
    };
  });
  app.get("/api/tracks/:entryId/geometry", async (req, reply) => {
    const signal = readSignal(reply);
    const p = entryParams.parse(req.params),
      q = z
        .object({
          version_id: id.optional(),
          presentation_id: id.optional(),
          raw: z.enum(["true", "false"]).default("false"),
        })
        .parse(req.query);
    const bytes = await geometry.get(
      (await get()).file,
      p.entryId,
      { ...q, raw: q.raw === "true" },
      signal,
    );
    return reply.type("application/json; charset=utf-8").send(bytes);
  });
  app.post("/api/tracks/detect", async (req, reply) => {
    const signal = readSignal(reply);
    const { gapSeconds, gapMeters } = GAP_DETECTION_THRESHOLDS.standard;
    const base = z.strictObject({
      archive_id: id,
      target: ArchiveRefSchema,
      segment_id: id,
    });
    const q = z
      .discriminatedUnion("kind", [
        base.extend({
          kind: z.literal("gaps"),
          options: z
            .strictObject({
              gapSeconds: z.number().nonnegative().default(gapSeconds),
              gapMeters: z.number().nonnegative().default(gapMeters),
            })
            .prefault({}),
        }),
        base.extend({
          kind: z.literal("drift"),
          options: DriftOptionsSchema.prefault({}),
        }),
      ])
      .parse(req.body);
    const { file } = await get(),
      meta = detectionMeta(file, q.archive_id, q.target);
    const raw = await archive.readObject(file, meta.sha256, signal);
    return detectTrackSegment(analysisWorkers, { ...meta, raw }, q, signal);
  });
  app.post(
    "/api/tracks/import-line",
    { bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      const signal = readSignal(reply);
      const { kml } = z
        .object({
          kml: z
            .string()
            .min(1)
            .max(8 * 1024 * 1024),
        })
        .strict()
        .parse(req.body);
      const result = await analysisWorkers.run(
        new TextEncoder().encode(kml),
        {
          kind: "import-line",
        },
        signal,
      );
      return { coordinates: result.imported_line! };
    },
  );
}
