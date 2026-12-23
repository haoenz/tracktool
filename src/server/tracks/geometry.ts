import { createHash } from "node:crypto";
import { checkCancelled } from "../../domain/errors.js";
import { LruStore } from "../../shared/lru.js";
import { SharedReads } from "../../infrastructure/shared-reads.js";
import { geometryMeta } from "../../infrastructure/archive/track-queries.js";
import { inputGeometry } from "../../infrastructure/archive/track-reader.js";
import type { ArchiveClient } from "../../infrastructure/archive/client.js";
import type { XmlPort } from "../../services/ports.js";

/** Only retain serialized responses. A point array can cost many times its wire size. */
export class GeometryResponses {
  private readonly pending = new SharedReads<Buffer>();
  private readonly cache: LruStore<string, Buffer>;

  constructor(
    private readonly archive: Pick<ArchiveClient, "readObject">,
    private readonly xml: XmlPort,
    budget = 16 * 1024 * 1024,
  ) {
    this.cache = new LruStore(32, budget, (bytes) => bytes.byteLength);
  }

  async get(
    file: string,
    entryId: string,
    query: { version_id?: string; presentation_id?: string; raw: boolean },
    signal: AbortSignal,
  ) {
    checkCancelled(signal);
    const { archiveId, presentationId, meta } = geometryMeta(
      file,
      entryId,
      query.version_id,
      query.presentation_id,
    );
    // Restoring a backup and replaying a request key can reuse IDs with different settings.
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          file,
          archiveId,
          entryId,
          presentationId,
          meta,
          query.raw,
        ]),
      )
      .digest("hex");
    return this.pending.run(key, signal, async (shared) => {
      // Always verify the original object, even if its previous geometry is cached.
      const raw = await this.archive.readObject(file, meta.sha256, shared);
      checkCancelled(shared);
      const hit = this.cache.get(key);
      if (hit) return hit;
      const result = await inputGeometry(
        this.xml,
        { ...meta, raw },
        shared,
        query.raw,
      );
      checkCancelled(shared);
      const bytes = Buffer.from(JSON.stringify(result));
      this.cache.set(key, bytes);
      return bytes;
    });
  }
}
