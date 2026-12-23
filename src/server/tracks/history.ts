import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  operationDetail,
  trackHistory,
  trackTimeline,
} from "../../infrastructure/archive/track-reader.js";
import {
  historicalDigest,
  trackSources,
} from "../../infrastructure/archive/track-queries.js";
import {
  id,
  page,
  entryParams,
  versionParams,
  readSignal,
  type TrackRouteContext,
} from "./context.js";

export function historyRoutes(
  app: FastifyInstance,
  { get, archive }: TrackRouteContext,
) {
  app.get("/api/tracks/:entryId/history", async (req) => {
    const { entryId } = entryParams.parse(req.params);
    return trackTimeline(
      (await get()).file,
      entryId,
      page.parse(req.query).cursor,
    );
  });
  app.get("/api/tracks/:entryId/versions", async (req) => {
    const p = entryParams.parse(req.params);
    return trackHistory(
      (await get()).file,
      p.entryId,
      page.parse(req.query).cursor,
    );
  });
  app.get("/api/tracks/:entryId/versions/:versionId", async (req, reply) => {
    const signal = readSignal(reply);
    const p = versionParams.parse(req.params),
      q = page.extend({ presentation_id: id.optional() }).parse(req.query);
    return archive.trackDetail(
      (await get()).file,
      p.entryId,
      p.versionId,
      q.presentation_id,
      q.cursor,
      signal,
    );
  });
  app.get(
    "/api/tracks/:entryId/versions/:versionId/raw",
    async (req, reply) => {
      const p = versionParams.parse(req.params),
        { file } = await get(),
        digest = historicalDigest(file, p.entryId, p.versionId);
      const raw = await archive.readObject(file, digest);
      return reply
        .type("application/vnd.google-earth.kml+xml")
        .header("Content-Disposition", 'attachment; filename="track.kml"')
        .send(Buffer.from(raw));
    },
  );
  app.get("/api/tracks/:entryId/sources", async (req) => {
    const p = entryParams.parse(req.params),
      q = page.parse(req.query);
    return trackSources((await get()).file, p.entryId, q.cursor);
  });
  app.get("/api/tracks/operations/:operationId", async (req) =>
    operationDetail(
      (await get()).file,
      z.object({ operationId: id }).parse(req.params).operationId,
    ),
  );
}
