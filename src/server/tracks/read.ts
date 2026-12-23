import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { downloadBytes } from "../../infrastructure/archive/download.js";
import { exportSelectedOriginals } from "../../infrastructure/archive/selected-export.js";
import { trackCatalog } from "../../infrastructure/archive/track-reader.js";
import {
  id,
  page,
  entryParams,
  readSignal,
  type TrackRouteContext,
} from "./context.js";

export function readRoutes(
  app: FastifyInstance,
  { get, archive }: TrackRouteContext,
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
  app.get("/api/tracks/:entryId", async (req, reply) => {
    const signal = readSignal(reply);
    const p = entryParams.parse(req.params);
    const q = page.parse(req.query);
    return archive.trackDetail(
      (await get()).file,
      p.entryId,
      undefined,
      undefined,
      q.cursor,
      signal,
    );
  });
  app.get("/api/tracks/:entryId/download", async (req, reply) => {
    const { entryId } = entryParams.parse(req.params);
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
}
