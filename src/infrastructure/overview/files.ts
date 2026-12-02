import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { LruStore } from "../../domain/lru.js";
import {
  OVERVIEW_TILING,
  project,
  type ExtentSnapshot,
} from "../../domain/overview.js";
import type { OverviewCrs } from "../../shared/overview.js";
import { SCHEMA_VERSION } from "../archive/schema.js";
import { PARSER_VERSION } from "../track-index.js";
import { FORMAT, LIMITS, Manifest, type SourceStamp } from "./types.js";

export const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const generation = (root: string, version: string) =>
  path.join(root, "generations", version);
export function openSource(source: string): Database.Database {
  const db = new Database(source, {
    readonly: true,
    fileMustExist: true,
    timeout: 1000,
  });
  if (db.pragma("user_version", { simple: true }) !== SCHEMA_VERSION) {
    db.close();
    throw new AppError("USER_INPUT", "轨迹库版本不支持地图概览");
  }
  return db;
}
export function readStamp(source: string): SourceStamp {
  const db = openSource(source);
  try {
    return stampIn(db);
  } finally {
    db.close();
  }
}
export function stampIn(db: Database.Database): SourceStamp {
  const row = db
    .prepare("SELECT archive_id,revision FROM archive_meta WHERE singleton=1")
    .get() as { archive_id: string; revision: number } | undefined;
  if (!row) throw new AppError("USER_INPUT", "轨迹库缺少版本信息");
  return { archiveId: row.archive_id, revision: row.revision };
}
export function fingerprint(stamp: SourceStamp, crs: OverviewCrs) {
  return digest(
    JSON.stringify({
      archiveId: stamp.archiveId,
      revision: stamp.revision,
      crs,
      format: FORMAT,
      parser: PARSER_VERSION,
      coordinates: 3,
      tiling: OVERVIEW_TILING,
    }),
  );
}
export async function atomic(file: string, bytes: string | Uint8Array) {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(tmp, bytes, { mode: 0o600 });
  await rename(tmp, file);
}
export async function boundedRead(file: string, limit: number) {
  if ((await stat(file)).size > limit)
    throw new AppError("TOOL", "地图缓存超过读取上限");
  const bytes = await readFile(file);
  if (bytes.length > limit) throw new AppError("TOOL", "地图缓存超过读取上限");
  return bytes;
}
export async function readManifest(root: string, version: string) {
  const manifest = Manifest.parse(
    JSON.parse(
      (
        await boundedRead(
          path.join(generation(root, version), "manifest.json"),
          LIMITS.buildBytes,
        )
      ).toString(),
    ),
  );
  if (manifest.version !== version)
    throw new AppError("TOOL", "地图缓存版本不一致");
  return manifest;
}
const Coordinates = z.object({
  tunnel_segments: z.array(z.number().int().nonnegative()).optional(),
  name: z.string(),
  tags: z.string(),
  date: z.string(),
  distance_m: z.number().nonnegative(),
  start_time_us: z
    .string()
    .regex(/^-?\d+$/)
    .nullable(),
  segments: z.array(
    z.array(z.tuple([z.number().finite(), z.number().finite()])),
  ),
  points: z.number().int().nonnegative(),
});
export type Coordinates = z.infer<typeof Coordinates>;
export function objectPath(root: string, sha: string) {
  return path.join(root, "objects", `${sha}.gz`);
}
export function fragmentPath(root: string, key: string) {
  return path.join(root, "objects", `${key}.json`);
}
type FragmentBounds = {
  top: number;
  bottom: number;
  intervals: ExtentSnapshot["intervals"];
};
const projected = (extent?: ExtentSnapshot): FragmentBounds | undefined =>
  extent && {
    top: Math.max(0, project([0, extent.north])[1]),
    bottom: Math.min(1, project([0, extent.south])[1]),
    intervals: extent.intervals,
  };
type TileFragment = {
  hash: string;
  visible?: FragmentBounds;
  tunnels?: FragmentBounds;
};
const fragmentIndex = new WeakMap<
  Manifest,
  {
    fragments: TileFragment[];
    tiles: LruStore<number, TileFragment[]>;
  }
>();
const fragmentBucketZoom = 4;

function intersects(
  bounds: FragmentBounds | undefined,
  left: number,
  right: number,
  top: number,
  bottom: number,
) {
  if (!bounds || bounds.top > bottom || bounds.bottom < top) return false;
  return bounds.intervals.some(
    ([west, east]) =>
      (east >= left && west <= right) ||
      (left < -180 && east - 360 >= left && west - 360 <= right) ||
      (right > 180 && east + 360 >= left && west + 360 <= right),
  );
}
function intersectTile(
  fragments: TileFragment[],
  z: number,
  x: number,
  y: number,
) {
  const n = 2 ** z,
    margin = OVERVIEW_TILING.buffer / OVERVIEW_TILING.extent + 1e-9;
  const left = ((x - margin) / n) * 360 - 180,
    right = ((x + 1 + margin) / n) * 360 - 180;
  const top = (y - margin) / n,
    bottom = (y + 1 + margin) / n;
  return fragments.filter(
    (f) =>
      intersects(f.visible, left, right, top, bottom) ||
      intersects(f.tunnels, left, right, top, bottom),
  );
}
export function tileFragments(
  manifest: Manifest,
  z: number,
  x: number,
  y: number,
) {
  let index = fragmentIndex.get(manifest);
  if (!index) {
    index = {
      fragments: Object.values(manifest.fragments).map((f) => ({
        hash: f.hash,
        visible: projected(f.visible),
        tunnels: projected(f.tunnels),
      })),
      tiles: new LruStore(32, 2 * LIMITS.entries, (rows) => rows.length),
    };
    fragmentIndex.set(manifest, index);
  }
  if (z === 0) return index.fragments.map((f) => f.hash);
  let candidates = index.fragments;
  if (z >= fragmentBucketZoom) {
    const scale = 2 ** (z - fragmentBucketZoom);
    const bx = Math.floor(x / scale),
      by = Math.floor(y / scale);
    const key = by * 2 ** fragmentBucketZoom + bx;
    let bucket = index.tiles.get(key);
    if (!bucket) {
      bucket = intersectTile(candidates, fragmentBucketZoom, bx, by);
      index.tiles.set(key, bucket);
    }
    candidates = bucket;
  }
  return intersectTile(candidates, z, x, y).map((f) => f.hash);
}
export function overviewTileKey(
  fragments: string[],
  z: number,
  x: number,
  y: number,
) {
  return digest(JSON.stringify([FORMAT, z, x, y, fragments]));
}
export function encodeObject(sha: string, value: Coordinates) {
  const payload = JSON.stringify(value);
  return gzipSync(
    JSON.stringify({
      sha,
      parser: PARSER_VERSION,
      hash: digest(payload),
      payload,
    }),
  );
}
export async function readObject(
  root: string,
  sha: string,
): Promise<Coordinates> {
  const bytes = await boundedRead(objectPath(root, sha), LIMITS.buildBytes);
  const item = JSON.parse(
    gunzipSync(bytes, { maxOutputLength: LIMITS.buildBytes }).toString(),
  ) as { sha: string; parser: number; hash: string; payload: string };
  if (
    item.sha !== sha ||
    item.parser !== PARSER_VERSION ||
    digest(item.payload) !== item.hash
  )
    throw new AppError("TOOL", "地图几何缓存校验失败");
  const data = Coordinates.parse(JSON.parse(item.payload));
  if (data.points !== data.segments.reduce((n, s) => n + s.length, 0))
    throw new AppError("TOOL", "地图几何点数不一致");
  return data;
}
