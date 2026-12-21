import { gzipSync } from "node:zlib";
import { AppError } from "../../domain/errors.js";
import { LruStore } from "../../domain/lru.js";
import { pointLimit } from "../../shared/packed.js";
import { encodeSamples } from "../../shared/sample-codec.js";
import { rawObject } from "../archive/database.js";
import { withDocument } from "../xml/document.js";
import { readCheckedTrack } from "../xml/trackdata.js";
import { digest, openSource, stampIn } from "./files.js";
import type { Manifest } from "./types.js";

// Parse only on a cache miss. Presentation IDs, titles, tags and XML element
// IDs must not invalidate the same ordered sequence of observations.
export function encodeTrackSamples(raw: Uint8Array) {
  const { data, samples } = withDocument(raw, (doc) => readCheckedTrack(doc));
  let i = 0;
  return encodeSamples(
    data.tracks.map((t) =>
      t.segments.map((s) => ({
        type: s.kind === "gx:Track" ? 1 : 0,
        longitude: s.longitude,
        latitude: s.latitude,
        altitude: s.altitude,
        time: s.time_us,
        fields: samples[i++]!.columns.filter((c) => c.field !== "时间戳"),
      })),
    ),
  );
}
const cache = new LruStore<string, { data: Buffer; hash: string }>(
  10000,
  48 * 1024 ** 2,
  (item) => item.data.length,
);
export function sampleBatch(
  source: string,
  manifest: Manifest,
  ids: string[],
  index: boolean,
) {
  const byId = new Map(manifest.entries.map((e) => [e.id, e]));
  let points = 0;
  const rows = ids.map((id) => {
    const e = byId.get(id);
    if (!e?.sampling || e.error || (points += e.sampling.points) > pointLimit)
      throw new AppError("USER_INPUT", "采样数据不可用或超过批次上限");
    return e;
  });
  const db = openSource(source);
  try {
    db.exec("BEGIN");
    const stamp = stampIn(db);
    if (
      stamp.archiveId !== manifest.archiveId ||
      stamp.revision !== manifest.revision
    )
      throw new AppError("USER_INPUT", "轨迹库已更新，请刷新后重试");
    const parts: Buffer[] = [];
    let bytes = 0;
    const descriptors = rows.map((e) => {
      let item = cache.get(e.sha256);
      if (!item) {
        try {
          const data = gzipSync(encodeTrackSamples(rawObject(db, e.sha256)));
          item = { data, hash: digest(data) };
          cache.set(e.sha256, item);
        } catch (error) {
          // One historical file with misaligned samples must not block the library.
          if (index && error instanceof AppError) return null;
          throw error;
        }
      }
      if (!index) {
        bytes += item.data.length;
        if (bytes > 32 * 1024 * 1024)
          throw new AppError("USER_INPUT", "采样批次过大");
        const size = Buffer.alloc(4);
        size.writeUInt32LE(item.data.length);
        parts.push(size, item.data);
      }
      return { hash: item.hash, bytes: item.data.length };
    });
    return index ? descriptors : Buffer.concat(parts);
  } finally {
    db.close();
  }
}
