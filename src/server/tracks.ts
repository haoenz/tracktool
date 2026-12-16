import { MAX_PROFILE_PIXELS } from "../shared/speed-chart.js";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AppError } from "../domain/errors.js";
import { bindSegments, detectSegmentGaps } from "../domain/presentation.js";
import { TrackAnalysisCache } from "../infrastructure/archive/analysis-cache.js";
import { ArchiveClient } from "../infrastructure/archive/client.js";
import { readTransaction } from "../infrastructure/archive/database.js";
import { downloadBytes } from "../infrastructure/archive/download.js";
import { EditPreviews } from "../infrastructure/archive/edit-previews.js";
import { EditError } from "../infrastructure/archive/edit-receipt.js";
import { exportSelectedOriginals } from "../infrastructure/archive/selected-export.js";
import {
  inputGeometry,
  operationDetail,
  trackCatalog,
  trackHistory,
  trackTimeline,
  versionInputMeta,
  type VersionInputMeta,
} from "../infrastructure/archive/track-reader.js";
import {
  archiveId,
  checkRef,
  currentEntry,
} from "../infrastructure/archive/versions.js";
import { TaskQueue } from "../infrastructure/task-queue.js";
import { XmlWorkers } from "../infrastructure/xml/client.js";
import {
  ArchiveRefSchema,
  RollbackApplySchema,
  RollbackPreviewSchema,
} from "../shared/archive-actions.js";
import {
  DriftOptionsSchema,
  EditApplySchema,
  EditRequestSchema,
  GAP_DETECTION_THRESHOLDS,
} from "../shared/track-edit.js";

const id = z.string().min(1).max(200),
  page = z.object({
    cursor: z.coerce.number().int().min(0).max(1000000).default(0),
  });
function rollbackConflict(error: unknown): never {
  if (
    error instanceof AppError &&
    "reason" in error &&
    error.reason === "SOURCE_CHANGED"
  )
    throw new EditError("SOURCE_CHANGED", error.message);
  throw error;
}
export function trackRoutes(
  app: FastifyInstance,
  get: () => Promise<{ queue: TaskQueue; edits: EditPreviews; file: string }>,
) {
  app.post("/api/tracks/download", async (req, reply) => {
    const { ids } = z
      .object({ ids: z.array(id).min(1).max(200) })
      .strict()
      .parse(req.body);
    return reply
      .type("application/zip")
      .header(
        "Content-Disposition",
        'attachment; filename="tracktool-originals.zip"',
      )
      .send(await exportSelectedOriginals((await get()).file, ids));
  });
  app.get("/api/tracks", async (req) => {
    const q = page
      .extend({ search: z.string().max(200).default("") })
      .parse(req.query);
    return trackCatalog((await get()).file, q.search, q.cursor);
  });
  const analysisWorkers = new XmlWorkers(2, 8);
  const analysisCache = new TrackAnalysisCache(analysisWorkers);
  // Details can decode historical endpoints from KML, off the HTTP loop.
  const archive = new ArchiveClient();
  const source = async (file: string, meta: VersionInputMeta) => ({
    version_id: meta.version_id,
    segments: meta.segments,
    settings: meta.settings,
    raw: await archive.readObject(file, meta.sha256),
  });
  app.addHook("onClose", async () => {
    await analysisWorkers.close();
    await archive.close();
  });
  app.get("/api/tracks/:entryId", async (req) => {
    const p = z.object({ entryId: id }).parse(req.params);
    const q = page.parse(req.query);
    return archive.trackDetail(
      (await get()).file,
      p.entryId,
      undefined,
      undefined,
      q.cursor,
    );
  });
  app.get("/api/tracks/:entryId/analysis", async (req, reply) => {
    const { entryId } = z.object({ entryId: id }).parse(req.params);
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
    const controller = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    const result = await analysisCache.get(
      (await get()).file,
      entryId,
      sha256,
      controller.signal,
      "axis" in query ? { axis: query.axis, pixels: query.pixels } : undefined,
      query.source,
    );
    return reply.header("Cache-Control", "no-store").send(result);
  });
  app.get("/api/tracks/:entryId/download", async (req, reply) => {
    const { entryId } = z.object({ entryId: id }).parse(req.params);
    const { sha256 } = z
      .object({ sha256: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(req.query);
    const result = downloadBytes((await get()).file, {
      entry_id: entryId,
      expected_sha256: sha256,
    });
    return reply
      .type("application/vnd.google-earth.kml+xml")
      .header("Cache-Control", "no-store")
      .header(
        "Content-Disposition",
        `attachment; filename="track.kml"; filename*=UTF-8''${encodeURIComponent(result.name)}`,
      )
      .send(Buffer.from(result.bytes));
  });
  app.get("/api/tracks/:entryId/history", async (req) => {
    const { entryId } = z.object({ entryId: id }).parse(req.params);
    return trackTimeline(
      (await get()).file,
      entryId,
      page.parse(req.query).cursor,
    );
  });
  const rollbackTarget = z.object({ entryId: id });
  app.post("/api/tracks/:entryId/rollback/preview", async (req) => {
    const { entryId } = rollbackTarget.parse(req.params);
    const { operation_id } = RollbackPreviewSchema.parse(req.body);
    return archive
      .previewRollback((await get()).file, entryId, operation_id)
      .catch(rollbackConflict);
  });
  app.post("/api/tracks/:entryId/rollback/apply", async (req) => {
    const { entryId } = rollbackTarget.parse(req.params);
    const input = RollbackApplySchema.parse(req.body);
    if (input.expected.entry_id !== entryId)
      throw new AppError("USER_INPUT", "回退行程标识不一致");
    return archive
      .applyRollback((await get()).file, input)
      .catch(rollbackConflict);
  });
  app.post("/api/tracks/:entryId/rollback/backup", async (req, reply) => {
    const { entryId } = rollbackTarget.parse(req.params);
    const input = RollbackApplySchema.parse(req.body);
    if (input.expected.entry_id !== entryId)
      throw new AppError("USER_INPUT", "回退行程标识不一致");
    const { file } = await get();
    const preview = await archive
      .previewRollback(file, entryId, input.operation_id)
      .catch(rollbackConflict);
    if (
      preview.request.plan_sha256 !== input.plan_sha256 ||
      preview.request.archive_id !== input.archive_id
    )
      throw new EditError(
        "SOURCE_CHANGED",
        "轨迹或关联历史已变化，请重新检查回退范围",
      );
    const directory = await mkdtemp(
      join(tmpdir(), "tracktool-rollback-backup-"),
    );
    const backup = join(directory, "archive.sqlite3");
    const clean = () => rm(directory, { recursive: true, force: true });
    try {
      const stamp = await archive.backupSnapshot(file, backup);
      if (stamp.archive_id !== input.archive_id)
        throw new AppError("USER_INPUT", "备份期间轨迹库已切换");
      if (reply.raw.destroyed) {
        await clean();
        return;
      }
      const stream = createReadStream(backup);
      stream.once("close", () => void clean().catch(() => {}));
      reply.raw.once("close", () => stream.destroy());
      return reply
        .type("application/octet-stream")
        .header(
          "Content-Disposition",
          'attachment; filename="tracktool-backup.sqlite3"',
        )
        .send(stream);
    } catch (error) {
      await clean();
      throw error;
    }
  });
  app.get("/api/tracks/:entryId/versions", async (req) => {
    const p = z.object({ entryId: id }).parse(req.params);
    return trackHistory(
      (await get()).file,
      p.entryId,
      page.parse(req.query).cursor,
    );
  });
  app.get("/api/tracks/:entryId/versions/:versionId", async (req) => {
    const p = z.object({ entryId: id, versionId: id }).parse(req.params),
      q = page.extend({ presentation_id: id.optional() }).parse(req.query);
    return archive.trackDetail(
      (await get()).file,
      p.entryId,
      p.versionId,
      q.presentation_id,
      q.cursor,
    );
  });
  app.get(
    "/api/tracks/:entryId/versions/:versionId/raw",
    async (req, reply) => {
      const p = z.object({ entryId: id, versionId: id }).parse(req.params),
        { file } = await get(),
        row = readTransaction(file, (db) => {
          return db
            .prepare(
              "SELECT sha256 FROM track_versions WHERE entry_id=? AND id=?",
            )
            .get(p.entryId, p.versionId) as { sha256: string } | undefined;
        });
      if (!row) throw new AppError("USER_INPUT", "版本不存在");
      const raw = await archive.readObject(file, row.sha256);
      return reply
        .type("application/vnd.google-earth.kml+xml")
        .header("Content-Disposition", 'attachment; filename="track.kml"')
        .send(Buffer.from(raw));
    },
  );
  app.get("/api/tracks/:entryId/sources", async (req) => {
    const p = z.object({ entryId: id }).parse(req.params),
      q = page.parse(req.query);
    return readTransaction((await get()).file, (db) => {
      currentEntry(db, p.entryId);
      const locations = db
        .prepare(
          "SELECT l.* FROM track_source_locations l JOIN track_versions v ON v.id=l.version_id WHERE v.entry_id=? ORDER BY l.rowid LIMIT 101 OFFSET ?",
        )
        .all(p.entryId, q.cursor);
      const lineage = db
        .prepare(
          "SELECT s.*,v.entry_id AS source_entry_id FROM track_segment_sources s JOIN track_versions o ON o.id=s.version_id JOIN track_versions v ON v.id=s.source_version_id WHERE o.entry_id=? ORDER BY s.rowid LIMIT 101 OFFSET ?",
        )
        .all(p.entryId, q.cursor);
      return {
        locations: locations.slice(0, 100),
        lineage: lineage.slice(0, 100),
        next_cursor:
          locations.length > 100 || lineage.length > 100
            ? q.cursor + 100
            : null,
      };
    });
  });
  app.get("/api/tracks/operations/:operationId", async (req) =>
    operationDetail(
      (await get()).file,
      z.object({ operationId: id }).parse(req.params).operationId,
    ),
  );
  app.get("/api/tracks/:entryId/tag", async (req) => {
    const { entryId } = z.object({ entryId: id }).parse(req.params);
    const { version_id } = z.object({ version_id: id }).parse(req.query),
      { file } = await get(),
      row = readTransaction(file, (db) => {
        const entry = currentEntry(db, entryId);
        return db
          .prepare(
            "SELECT sha256 FROM track_versions WHERE id=? AND entry_id=?",
          )
          .get(version_id, entry.entry_id) as { sha256: string } | undefined;
      });
    if (!row) throw new AppError("USER_INPUT", "轨迹版本不存在");
    const input = await archive.readObject(file, row.sha256);
    return {
      tag: (await analysisWorkers.run(input, { kind: "content" })).content!.tag,
    };
  });
  app.get("/api/tracks/:entryId/geometry", async (req) => {
    const p = z.object({ entryId: id }).parse(req.params),
      q = z
        .object({
          version_id: id.optional(),
          presentation_id: id.optional(),
          raw: z.enum(["true", "false"]).default("false"),
        })
        .parse(req.query);
    const { file } = await get(),
      meta = readTransaction(file, (db) => {
        const e = currentEntry(db, p.entryId);
        return versionInputMeta(
          db,
          e.entry_id,
          q.version_id ?? e.version_id,
          q.presentation_id ?? e.presentation_id,
        );
      });
    return inputGeometry(await source(file, meta), undefined, q.raw === "true");
  });
  app.post("/api/tracks/detect", async (req) => {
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
      meta = readTransaction(file, (db) => {
        if (archiveId(db) !== q.archive_id)
          throw new AppError("USER_INPUT", "轨迹库已切换");
        checkRef(db, q.target);
        return versionInputMeta(
          db,
          q.target.entry_id,
          q.target.version_id,
          q.target.presentation_id,
        );
      }),
      input = await source(file, meta);
    if (q.kind === "drift") {
      const result = await analysisWorkers.run(input.raw, {
        kind: "drift",
        segments: input.segments,
        segment_id: q.segment_id,
        options: q.options,
      });
      return { ranges: result.drift! };
    }
    const data = (
      await analysisWorkers.run(input.raw, {
        kind: "tracks",
        source: "detect",
      })
    ).tracks!;
    const segment = bindSegments(data, input.segments).find(
      (s) => s.segment_id === q.segment_id,
    );
    if (!segment) throw new AppError("USER_INPUT", "未知段");
    const candidates = detectSegmentGaps(segment, q.options);
    return {
      after_point_indices: candidates.map((point) => point.after_point_index),
      candidates,
    };
  });
  app.post(
    "/api/tracks/import-line",
    { bodyLimit: 16 * 1024 * 1024 },
    async (req) => {
      const { kml } = z
        .object({
          kml: z
            .string()
            .min(1)
            .max(8 * 1024 * 1024),
        })
        .strict()
        .parse(req.body);
      const result = await analysisWorkers.run(new TextEncoder().encode(kml), {
        kind: "import-line",
      });
      return { coordinates: result.imported_line! };
    },
  );
  app.post(
    "/api/tracks/edit-previews",
    { bodyLimit: 32 * 1024 * 1024 },
    async (req, reply) => {
      const input = EditRequestSchema.parse(req.body),
        preview_id = randomUUID(),
        { queue } = await get();
      const task = await queue.preview({
        operation: "track:preview",
        inputs: [],
        options: { trackPreview: { id: preview_id, request: input } },
      });
      return reply.code(202).send({ task_id: task.id, preview_id });
    },
  );
  app.get("/api/tracks/edit-previews/:previewId", async (req) => {
    const p = z.object({ previewId: z.string().uuid() }).parse(req.params),
      { edits, file } = await get();
    return edits.get(file, p.previewId);
  });
  app.get("/api/tracks/edit-previews/:previewId/geometry", async (req) => {
    const p = z.object({ previewId: z.string().uuid() }).parse(req.params),
      q = z
        .object({
          index: z.coerce.number().int().min(0).max(100).default(0),
          before: z.enum(["true", "false"]).default("false"),
        })
        .parse(req.query),
      { edits, file } = await get();
    return edits.geometry(
      file,
      p.previewId,
      q.index,
      undefined,
      q.before === "true",
    );
  });
  app.get("/api/tracks/edit-previews/:previewId/altitude", async (req) => {
    const p = z.object({ previewId: z.string().uuid() }).parse(req.params),
      q = z
        .object({
          index: z.coerce.number().int().min(0).max(100).default(0),
        })
        .parse(req.query),
      { edits, file } = await get();
    return edits.altitude(file, p.previewId, q.index);
  });
  app.get("/api/tracks/edit-previews/:previewId/raw", async (req, reply) => {
    const p = z.object({ previewId: z.string().uuid() }).parse(req.params),
      q = z
        .object({ index: z.coerce.number().int().min(0).max(100).default(0) })
        .parse(req.query),
      { edits, file } = await get();
    return reply
      .type("application/vnd.google-earth.kml+xml")
      .header("Content-Disposition", 'attachment; filename="preview.kml"')
      .send(Buffer.from(edits.raw(file, p.previewId, q.index)));
  });
  app.post("/api/tracks/edit-previews/:previewId/apply", async (req, reply) => {
    const p = z.object({ previewId: z.string().uuid() }).parse(req.params),
      input = EditApplySchema.parse(req.body);
    if (p.previewId !== input.preview_id)
      throw new AppError("USER_INPUT", "预览标识不一致");
    const task = await (await get()).queue.applyEdit(input);
    return reply.code(202).send({ task_id: task.id });
  });
}
