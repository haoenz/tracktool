import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../../domain/errors.js";
import { EditError } from "../../infrastructure/archive/edit-receipt.js";
import {
  RollbackApplySchema,
  RollbackPreviewSchema,
} from "../../shared/archive-actions.js";
import { entryParams, type TrackRouteContext } from "./context.js";

function rollbackConflict(error: unknown): never {
  if (
    error instanceof AppError &&
    "reason" in error &&
    error.reason === "SOURCE_CHANGED"
  )
    throw new EditError("SOURCE_CHANGED", error.message);
  throw error;
}

export function rollbackRoutes(
  app: FastifyInstance,
  { get, archive }: TrackRouteContext,
) {
  app.post("/api/tracks/:entryId/rollback/preview", async (req) => {
    const { entryId } = entryParams.parse(req.params);
    const { operation_id } = RollbackPreviewSchema.parse(req.body);
    return archive
      .previewRollback((await get()).file, entryId, operation_id)
      .catch(rollbackConflict);
  });
  app.post("/api/tracks/:entryId/rollback/apply", async (req) => {
    const { entryId } = entryParams.parse(req.params);
    const input = RollbackApplySchema.parse(req.body);
    if (input.expected.entry_id !== entryId)
      throw new AppError("USER_INPUT", "回退行程标识不一致");
    return archive
      .applyRollback((await get()).file, input)
      .catch(rollbackConflict);
  });
  app.post("/api/tracks/:entryId/rollback/backup", async (req, reply) => {
    const { entryId } = entryParams.parse(req.params);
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
}
