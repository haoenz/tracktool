import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { readFile, rename, stat, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import {
  OVERVIEW_TILING,
  projected,
  createTileLookup,
  type TileFragment,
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
    db.exec("BEGIN");
    return sourceState(db).stamp;
  } finally {
    db.close();
  }
}
export function sourceState(db: Database.Database) {
  const identity = stampIn(db);
  const rows = db
    .prepare(
      `SELECT id,path,sha256,category,filename_date,version_id,presentation_id,settings_sha256
          FROM active_archive_entries ORDER BY id`,
    )
    .all() as {
    id: string;
    path: string;
    sha256: string;
    category: string | null;
    filename_date: string | null;
    version_id: string;
    presentation_id: string;
    settings_sha256: string;
  }[];

  // A restored archive can have identical counters but different active rows.
  const stamp = { ...identity, sourceHash: digest(JSON.stringify(rows)) };
  return { stamp, rows };
}
export function stampIn(db: Database.Database) {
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
      sourceHash: stamp.sourceHash,
      crs,
      format: FORMAT,
      parser: PARSER_VERSION,
      coordinates: crs === "gcj02" ? 4 : 3,
      tiling: OVERVIEW_TILING,
    }),
  );
}
export async function atomic(file: string, bytes: string | Uint8Array) {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, bytes, { mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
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
  // Do not serve stale projected geometry while its replacement is building.
  if (
    manifest.version !== version ||
    manifest.fingerprint !== fingerprint(manifest, manifest.crs)
  )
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
export function samplePath(root: string, key: string) {
  return path.join(root, "samples", key + ".sample");
}
export function fragmentPath(root: string, key: string) {
  return path.join(root, "objects", `${key}.json`);
}
const fragmentIndex = new WeakMap<
  Manifest,
  ReturnType<typeof createTileLookup<TileFragment>>
>();

export function tileFragments(
  manifest: Manifest,
  z: number,
  x: number,
  y: number,
) {
  let lookup = fragmentIndex.get(manifest);
  if (!lookup) {
    lookup = createTileLookup(
      Object.values(manifest.fragments).map((f) => ({
        hash: f.hash,
        visible: projected(f.visible),
        tunnels: projected(f.tunnels),
      })),
    );
    fragmentIndex.set(manifest, lookup);
  }
  return lookup(z, x, y).map((f) => f.hash);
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
