import { gzipSync } from "node:zlib";
import { AppError } from "../../domain/errors.js";
import { LruStore } from "../../domain/lru.js";
import { pointLimit } from "../../shared/packed.js";
import {
  encodeSamples,
  maxSampleBytes,
  sampleIndexPoints,
} from "../../shared/sample-codec.js";
import { rawObject } from "../archive/database.js";
import { withDocument } from "../xml/document.js";
import { readCheckedTrack } from "../xml/trackdata.js";
import { digest, openSource, stampIn, samplePath } from "./files.js";
import { PARSER_VERSION } from "../track-index.js";
import { readFileSync, statSync } from "node:fs";
import type { Manifest, OverviewCommand } from "./types.js";

// Parse only on a cache miss. Presentation IDs, titles, tags and XML element
// IDs must not invalidate the same ordered sequence of observations.
export function encodeTrackSamples(raw: Uint8Array, version: 1 | 2 = 1) {
  return encodeSamples(trackSamples(raw), version);
}
export function trackSamples(raw: Uint8Array) {
  const { data, samples } = withDocument(raw, (doc) => readCheckedTrack(doc));
  let i = 0;
  return data.tracks.map((t) =>
    t.segments.map((s) => ({
      type: s.kind === "gx:Track" ? 1 : 0,
      longitude: s.longitude,
      latitude: s.latitude,
      altitude: s.altitude,
      time: s.time_us,
      fields: samples[i++]!.columns.filter((c) => c.field !== "时间戳"),
    })),
  );
}
type Member = { data: Buffer; hash: string; checksum: string };
type Descriptor = { hash: string; bytes: number; checksum?: string };
export type SampleBatch = {
  payload: Uint8Array | (Descriptor | null)[];
  writes: { key: string; bytes: Uint8Array }[];
};
const cache = new LruStore<string, Member>(
  4096,
  12 * 1024 ** 2,
  (item) => item.data.length,
);
const byManifest = new WeakMap<
  Manifest,
  Map<string, Manifest["entries"][number]>
>();

function diskMember(root: string, key: string): Member | undefined {
  const file = samplePath(root, key);
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat || stat.size <= 64 || stat.size > maxSampleBytes + 64) return;
    const stored = readFileSync(file);
    const hash = stored.subarray(32, 64).toString("hex");
    const data = stored.subarray(64);
    const checksum = digest(data);
    if (
      digest(key + hash + checksum) === stored.subarray(0, 32).toString("hex")
    )
      return { data, hash, checksum };
  } catch {
    /* Rebuild a missing or damaged member from the original. */
  }
}

export function sampleBatch(
  {
    source,
    root,
    ids,
    index,
    codec,
  }: Extract<OverviewCommand, { op: "samples" }>,
  manifest: Manifest,
): SampleBatch {
  let byId = byManifest.get(manifest);
  if (!byId) {
    byId = new Map(manifest.entries.map((e) => [e.id, e]));
    byManifest.set(manifest, byId);
  }
  let points = 0;
  const limit = codec === 2 && index ? sampleIndexPoints : pointLimit;
  const rows = ids.map((id) => {
    const e = byId.get(id);
    if (
      !e?.sampling ||
      e.error ||
      e.sampling.points > pointLimit ||
      (points += e.sampling.points) > limit
    )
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
    const writes: SampleBatch["writes"] = [];
    let bytes = 0,
      staged = 0;
    const descriptors = rows.map((e) => {
      const key = digest(JSON.stringify([PARSER_VERSION, codec, e.sha256]));
      let item = cache.get(key);
      if (!item) {
        item = codec === 2 ? diskMember(root, key) : undefined;
        if (!item) {
          try {
            const raw = encodeTrackSamples(rawObject(db, e.sha256), codec);
            const data = gzipSync(raw);
            if (data.length > maxSampleBytes)
              throw new AppError("USER_INPUT", "采样数据过大");
            const checksum = digest(data),
              hash = codec === 1 ? checksum : digest(raw);
            item = { data, hash, checksum };
            if (codec === 2 && (staged += data.length + 64) <= maxSampleBytes) {
              writes.push({
                key,
                bytes: Buffer.concat([
                  Buffer.from(digest(key + hash + checksum) + hash, "hex"),
                  data,
                ]),
              });
            }
          } catch (error) {
            // One historical file with misaligned samples must not block the library.
            if (index && error instanceof AppError) return null;
            throw error;
          }
        }
        cache.set(key, item);
      }
      if (!index) {
        bytes += item.data.length;
        if (bytes > maxSampleBytes)
          throw new AppError("USER_INPUT", "采样批次过大");
        const size = Buffer.alloc(4);
        size.writeUInt32LE(item.data.length);
        parts.push(size, item.data);
      }
      return {
        hash: item.hash,
        bytes: item.data.length,
        ...(codec === 2 ? { checksum: item.checksum } : {}),
      };
    });
    return { payload: index ? descriptors : Buffer.concat(parts), writes };
  } finally {
    db.close();
  }
}
