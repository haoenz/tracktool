import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { EditApplySchema, EditRequestSchema } from "../../shared/track-edit.js";
import { readSignal, type TrackRouteContext } from "./context.js";

const previewParams = z.object({ previewId: z.string().uuid() });
const previewQuery = z.object({
  index: z.coerce.number().int().min(0).max(100).default(0),
});

export function previewsRoutes(
  app: FastifyInstance,
  { get }: TrackRouteContext,
) {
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
    const p = previewParams.parse(req.params),
      { edits, file } = await get();
    return edits.get(file, p.previewId);
  });
  app.get(
    "/api/tracks/edit-previews/:previewId/geometry",
    async (req, reply) => {
      const signal = readSignal(reply);
      const p = previewParams.parse(req.params),
        q = previewQuery
          .extend({
            before: z.enum(["true", "false"]).default("false"),
          })
          .parse(req.query),
        { edits, file } = await get();
      return edits.geometry(
        file,
        p.previewId,
        q.index,
        signal,
        q.before === "true",
      );
    },
  );
  app.get(
    "/api/tracks/edit-previews/:previewId/altitude",
    async (req, reply) => {
      const signal = readSignal(reply);
      const p = previewParams.parse(req.params),
        q = previewQuery.parse(req.query),
        { edits, file } = await get();
      return edits.altitude(file, p.previewId, q.index, signal);
    },
  );
  app.get("/api/tracks/edit-previews/:previewId/raw", async (req, reply) => {
    const p = previewParams.parse(req.params),
      q = previewQuery.parse(req.query),
      { edits, file } = await get();
    return reply
      .type("application/vnd.google-earth.kml+xml")
      .header("Content-Disposition", 'attachment; filename="preview.kml"')
      .send(Buffer.from(edits.raw(file, p.previewId, q.index)));
  });
  app.post("/api/tracks/edit-previews/:previewId/apply", async (req, reply) => {
    const p = previewParams.parse(req.params),
      input = EditApplySchema.parse(req.body);
    if (p.previewId !== input.preview_id)
      throw new AppError("USER_INPUT", "预览标识不一致");
    const task = await (await get()).queue.applyEdit(input);
    return reply.code(202).send({ task_id: task.id });
  });
}
