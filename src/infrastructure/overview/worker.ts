import { overviewById } from "../../shared/overview.js";
import { LruStore } from "../../shared/lru.js";
import { sampleBatch } from "./samples.js";
import { gzipSync } from "node:zlib";
import { packGeometry, pointLimit } from "../../shared/packed.js";
import { parentPort } from "node:worker_threads";
import geojsonvt from "geojson-vt";
import { AppError, errorInfo } from "../../domain/errors.js";
import { currentDetail, detailGeometry } from "./detail.js";
import {
  OVERVIEW_TILING,
  fragmentBounds,
  type DisplayFeature,
} from "../../domain/overview.js";
import {
  boundedRead,
  digest,
  fragmentPath,
  readManifest,
  readObject,
} from "./files.js";
import { buildOverview, encodedTile } from "./build.js";
import { LIMITS, type OverviewCommand, type Manifest } from "./types.js";

let active: { key: string; index: ReturnType<typeof geojsonvt> } | undefined;
let snapshot: { key: string; manifest: Manifest } | undefined;

// Adjacent tile indexes often overlap. Bound retained rows by source bytes
// and feature count, and drop them alongside the index under heap pressure.
const parsed = new LruStore<string, { rows: DisplayFeature[]; bytes: number }>(
  2048,
  8 * 1024 ** 2,
  (r) => r.bytes + 128 * r.rows.length,
);
async function readFragment(root: string, hash: string) {
  const hit = parsed.get(hash);
  if (hit) return hit;
  const chunk = await boundedRead(
    fragmentPath(root, hash),
    LIMITS.buildBytes,
  ).catch(() => {
    throw new AppError("TOOL", "概览几何缓存损坏，请重建");
  });
  if (digest(chunk) !== hash)
    throw new AppError("TOOL", "概览几何缓存损坏，请重建");
  const item = {
    rows: JSON.parse(chunk.toString()) as DisplayFeature[],
    bytes: chunk.length,
  };
  parsed.set(hash, item);
  return item;
}
async function renderTile(command: Extract<OverviewCommand, { op: "tile" }>) {
  const { fragments } = command;
  const indexKey = command.root + "/" + digest(JSON.stringify(fragments));
  if (active?.key !== indexKey) {
    active = undefined;
    const features: DisplayFeature[] = [];
    let bytes = 0;
    for (const hash of fragments) {
      const item = await readFragment(command.root, hash);
      bytes += item.bytes;
      if (bytes > LIMITS.buildBytes)
        throw new AppError("TOOL", "概览几何缓存损坏，请重建");
      for (const feature of item.rows) features.push(feature);
    }
    active = {
      key: indexKey,
      index: geojsonvt(
        { type: "FeatureCollection", features },
        OVERVIEW_TILING,
      ),
    };
  }
  const bytes = encodedTile(active.index, command.z, command.x, command.y);
  if (
    active.index.tileCoords.length >= command.indexTiles ||
    process.memoryUsage().heapUsed >= LIMITS.indexHeapBytes
  ) {
    active = undefined;
    if (process.memoryUsage().heapUsed >= LIMITS.indexHeapBytes) parsed.clear();
  }
  return bytes;
}

async function run(command: OverviewCommand) {
  if (command.op === "current")
    return currentDetail(command.source, command.id);
  if (command.op === "build")
    return buildOverview(command.request, (progress) =>
      parentPort!.postMessage({ progress }),
    );
  if (command.op === "tile") return renderTile(command);
  const key = `${command.root}/${command.version}`;
  if (snapshot?.key !== key)
    snapshot = {
      key,
      manifest: await readManifest(command.root, command.version),
    };
  const { manifest } = snapshot;
  if (command.op === "samples") return sampleBatch(command, manifest);
  if (command.op === "packed") {
    const entries = overviewById(manifest.entries);
    let points = 0;
    const rows = command.ids.map((id) => {
      const entry = entries.get(id);
      if (!entry || entry.error)
        throw new AppError("USER_INPUT", "概览中没有该有效轨迹");
      points += entry.points;
      if (points > pointLimit)
        throw new AppError("USER_INPUT", "本批轨迹超过点数上限");
      return entry;
    });
    const parts: Buffer[] = [];
    for (const entry of rows) {
      const object = await readObject(
        command.root,
        entry.display_key ?? entry.sha256,
      );
      const data = gzipSync(packGeometry(object));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(data.length);
      parts.push(header, data);
    }
    return Buffer.concat(parts);
  }
  if (command.op === "bounds") {
    return fragmentBounds(manifest.fragments, command.ids, command.showTunnels);
  }
  const entry = overviewById(manifest.entries).get(command.id);
  if (!entry) throw new AppError("USER_INPUT", "概览中没有该轨迹");
  if (entry.error) throw new AppError("USER_INPUT", entry.error);
  if (entry.points > LIMITS.detailPoints)
    throw new AppError(
      "USER_INPUT",
      "轨迹超过详情点数上限，请使用分级地图或 CLI 查看",
    );
  const object = await readObject(
    command.root,
    entry.display_key ?? entry.sha256,
  );
  return {
    version: command.version,
    crs: "wgs84",
    entry,
    geometry: detailGeometry(entry.id, object),
  };
}
// The parent sends only one command at a time; this worker never owns HTTP state.
setImmediate(() => parentPort!.postMessage({ ready: true }));
parentPort!.on(
  "message",
  (message: { id: number; command: OverviewCommand }) => {
    void run(message.command).then(
      (result) => {
        // Transfer only independent buffers. Pooled or cached members stay owned here.
        const payload =
          result && typeof result === "object" && "payload" in result
            ? result.payload
            : result;
        const transfers =
          payload instanceof Uint8Array &&
          payload.buffer instanceof ArrayBuffer &&
          payload.buffer.byteLength === payload.byteLength
            ? [payload.buffer]
            : [];
        parentPort!.postMessage({ id: message.id, result }, transfers);
      },
      (error) =>
        parentPort!.postMessage({
          id: message.id,
          error: errorInfo(
            error instanceof AppError
              ? error
              : new AppError("TOOL", "地图缓存处理失败，请重试或重建", {
                  cause: error,
                }),
          ),
        }),
    );
  },
);
