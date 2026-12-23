import type { FastifyInstance } from "fastify";
import { TrackAnalysisCache } from "../infrastructure/archive/analysis-cache.js";
import { ArchiveClient } from "../infrastructure/archive/client.js";
import { XmlWorkers } from "../infrastructure/xml/client.js";
import type { GetTracks } from "./tracks/context.js";
import { readRoutes } from "./tracks/read.js";
import { historyRoutes } from "./tracks/history.js";
import { rollbackRoutes } from "./tracks/rollback.js";
import { analysisRoutes } from "./tracks/analysis.js";
import { previewsRoutes } from "./tracks/previews.js";

export function trackRoutes(app: FastifyInstance, get: GetTracks) {
  const analysisWorkers = new XmlWorkers(2, 8);
  const analysisCache = new TrackAnalysisCache(analysisWorkers);
  // Details can decode historical endpoints from KML, off the HTTP loop.
  const archive = new ArchiveClient();
  app.addHook("onClose", async () => {
    await analysisWorkers.close();
    await archive.close();
  });

  const context = { get, archive, analysisWorkers, analysisCache };
  readRoutes(app, context);
  historyRoutes(app, context);
  rollbackRoutes(app, context);
  analysisRoutes(app, context);
  previewsRoutes(app, context);
}
