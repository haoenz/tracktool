import type { FastifyReply } from "fastify";
import { z } from "zod";
import type { TrackAnalysisCache } from "../../infrastructure/archive/analysis-cache.js";
import type { ArchiveClient } from "../../infrastructure/archive/client.js";
import type { EditPreviews } from "../../infrastructure/archive/edit-previews.js";
import type { TaskQueue } from "../../infrastructure/task-queue.js";
import type { XmlPort } from "../../services/ports.js";

export const id = z.string().min(1).max(200);
export const page = z.object({
  cursor: z.coerce.number().int().min(0).max(1000000).default(0),
});

export const entryParams = z.object({ entryId: id });
export const versionParams = entryParams.extend({ versionId: id });

// Resolve the active archive for each request because it can change while the server is running.
export type GetTracks = () => Promise<{
  queue: TaskQueue;
  edits: EditPreviews;
  file: string;
}>;
export interface TrackRouteContext {
  get: GetTracks;
  archive: ArchiveClient;
  analysisCache: TrackAnalysisCache;
  analysisWorkers: XmlPort;
}

/** Only read-only handlers may tie work to the lifetime of an HTTP response. */
export function readSignal(reply: FastifyReply) {
  const controller = new AbortController();
  const cancel = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  if (reply.raw.destroyed) cancel();
  else reply.raw.once("close", cancel);
  return controller.signal;
}
