import geojsonvt from "geojson-vt";
import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import vtpbf from "vt-pbf";
import { AppError } from "../../domain/errors.js";
import { distance } from "../../domain/kml-edit.js";
import {
  OVERVIEW_TILING,
  OverviewExtent,
  overviewFeatures,
  type DisplayFeature,
} from "../../domain/overview.js";
import { pointCount } from "../../domain/trackdata.js";
import {
  overviewDate,
  type OverviewEntry,
  type OverviewProgress,
} from "../../shared/overview.js";
import { rawObject } from "../archive/database.js";
import {
  displayed,
  readPresentation,
  resolveTrack,
} from "../archive/presentation.js";
import { deserialize, PARSER_VERSION } from "../track-index.js";
import { withDocument } from "../xml/document.js";
import { readTrackData } from "../xml/trackdata.js";
import {
  atomic,
  digest,
  encodeObject,
  fingerprint,
  generation,
  fragmentPath,
  objectPath,
  openSource,
  readManifest,
  readObject,
  stampIn,
  type Coordinates,
} from "./files.js";
import {
  FORMAT,
  LIMITS,
  type BuildRequest,
  type Fragment,
  type Manifest,
} from "./types.js";

export function encodedTile(
  index: ReturnType<typeof geojsonvt>,
  z: number,
  x: number,
  y: number,
) {
  const raw = index.getTile(z, x, y);
  const features = (raw?.features ?? []).filter((f) =>
    f.tags?.role === "point"
      ? z < Number(f.tags.minLineZoom)
      : z >= Number(f.tags?.minLineZoom),
  );
  const bytes = vtpbf.fromGeojsonVt(
    { tracks: { features } },
    { extent: OVERVIEW_TILING.extent, version: 2 },
  );
  if (bytes.byteLength > LIMITS.tileBytes)
    throw new AppError("TOOL", "当前区域轨迹瓦片过大，请放大地图");
  return gzipSync(bytes);
}
function measureDistance(segments: [number, number][][]) {
  let total = 0;
  for (const segment of segments)
    for (let i = 1; i < segment.length; i++)
      total += distance(segment[i - 1]!, segment[i]!);
  return total;
}
export async function buildOverview(
  request: BuildRequest,
  progress: (p: OverviewProgress) => void,
): Promise<Manifest> {
  const { root, source, crs } = request;
  const version = randomBytes(16).toString("hex"),
    stage = path.join(root, `staging-${version}`);
  await mkdir(stage, { recursive: true });
  await mkdir(path.join(root, "objects"), { recursive: true });
  const db = openSource(source),
    entries: OverviewEntry[] = [],
    extent = new OverviewExtent();
  const fragments = new Map<string, Fragment>();
  let geometryBytes = 0,
    written = 0,
    points = 0;
  const account = (bytes: number) => {
    written += bytes;
    if (written > request.budget)
      throw new AppError("TOOL", "概览构建超过磁盘预留预算");
  };
  try {
    db.exec("BEGIN");
    const stamp = stampIn(db);
    if (fingerprint(stamp, crs) !== request.fingerprint)
      throw new AppError("CANCELLED", "轨迹库已更新，准备构建最新版本");
    const prior = request.previousVersion
      ? await readManifest(root, request.previousVersion).catch(() => undefined)
      : undefined;
    const previous = new Map(
      prior?.archiveId === stamp.archiveId &&
        prior.crs === crs &&
        prior.fingerprint === fingerprint(prior, crs)
        ? prior.entries.map((entry) => [entry.id, entry])
        : [],
    );
    const rows = db
      .prepare(
        `SELECT id,path,sha256,category,filename_date,version_id,presentation_id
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
    }[];
    if (rows.length > LIMITS.entries)
      throw new AppError(
        "TOOL",
        "轨迹条目超过当前概览容量，请调整后台容量方案",
      );
    const indexed = db.prepare(
      "SELECT geometry FROM kml_index WHERE sha256=? AND parser_version=? AND status='ok'",
    );
    for (const [i, row] of rows.entries()) {
      const key = digest(
        JSON.stringify([
          FORMAT,
          stamp.archiveId,
          crs,
          row.id,
          row.version_id,
          row.presentation_id,
          row.path,
          row.sha256,
          row.category,
          row.filename_date,
        ]),
      );
      const existing = previous.get(row.id);
      const fragment = prior?.fragments[row.id];
      if (existing && fragment?.key === key) {
        entries.push(existing);
        fragments.set(row.id, fragment);
        points += existing.points;
        geometryBytes += fragment.bytes;
        extent.includeSnapshot(fragment.visible);
        extent.includeSnapshot(fragment.tunnels);
        continue;
      }
      const entry: OverviewEntry = {
        id: row.id,
        entry: row.path,
        name: path.posix.basename(row.path),
        kind: row.category ?? "Unknown",
        date: overviewDate(row.filename_date),
        sha256: row.sha256,
        points: 0,
        segments: 0,
      };
      let features: DisplayFeature[];
      try {
        const ref = resolveTrack(db, { entry: row.path });
        const presentation = readPresentation(db, ref);
        entry.display_key = presentation.key;
        let value: Coordinates;
        try {
          value = await readObject(root, row.sha256);
        } catch {
          let data;
          const cached = indexed.get(row.sha256, PARSER_VERSION) as
            { geometry: Buffer | null } | undefined;
          if (cached?.geometry)
            try {
              data = deserialize(cached.geometry);
            } catch {
              /* Regenerate disposable index. */
            }
          data ??= withDocument(rawObject(db, row.sha256), (doc) =>
            readTrackData(doc),
          );
          // The first point in track order, even when later timestamps go backwards.
          const first = data.tracks
            .flatMap((t) => t.segments)
            .find((s) => s.longitude.length > 0)?.time_us?.[0];
          value = {
            name: data.name,
            tags: data.track_tags,
            start_time_us: first?.toString() ?? null,
            date:
              first === undefined
                ? ""
                : new Date(Math.floor(Number(first) / 1000) + 8 * 3600_000)
                    .toISOString()
                    .slice(0, 10),
            distance_m: measureDistance(
              data.tracks.flatMap((t) =>
                t.segments.map((s) =>
                  Array.from(
                    s.longitude,
                    (x, i) => [x, s.latitude[i]!] as [number, number],
                  ),
                ),
              ),
            ),
            points: pointCount(data),
            segments: data.tracks.flatMap((t) =>
              t.segments.map((s) =>
                Array.from(
                  s.longitude,
                  (lon, j) => [lon, s.latitude[j]!] as [number, number],
                ),
              ),
            ),
          };
          if (value.points > LIMITS.points)
            throw new AppError("TOOL", "单条轨迹超过概览点数预算");
          const bytes = encodeObject(row.sha256, value);
          account(bytes.length);
          await atomic(objectPath(root, row.sha256), bytes);
        }
        entry.tags = value.tags;
        entry.date = value.date || entry.date;
        entry.start_time_us = value.start_time_us ?? undefined;
        // Measuring every point is the expensive part of a rebuild; persist it
        // with the geometry object so unchanged tracks are not re-measured.
        entry.distance_m = value.distance_m;
        {
          try {
            value = await readObject(root, presentation.key);
          } catch {
            const source = {
              source: row.path,
              name: value.name,
              track_tags: "",
              start_name: "",
              end_name: "",
              tracks: [
                {
                  index: 1,
                  placemark_id: "",
                  name: value.name,
                  segments: value.segments.map((coords, i) => ({
                    kind:
                      presentation.segments[i]?.geometry_kind ??
                      ("LineString" as const),
                    geometry_id: "",
                    longitude: Float64Array.from(coords, (p) => p[0]),
                    latitude: Float64Array.from(coords, (p) => p[1]),
                    altitude: null,
                    time_us: null,
                  })),
                },
              ],
            };
            const display = displayed(
              source,
              presentation.segments,
              presentation.settings,
            );
            const data = display.data;
            value = {
              tunnel_segments: display.view.connections.map(
                (_, i) => display.view.segments.length + i,
              ),
              name: value.name,
              tags: value.tags,
              date: value.date,
              start_time_us: value.start_time_us,
              distance_m: measureDistance(
                data.tracks.flatMap((t) =>
                  t.segments.map((s) =>
                    Array.from(
                      s.longitude,
                      (x, i) => [x, s.latitude[i]!] as [number, number],
                    ),
                  ),
                ),
              ),
              points: pointCount(data),
              segments: data.tracks.flatMap((t) =>
                t.segments.map((s) =>
                  Array.from(
                    s.longitude,
                    (x, i) => [x, s.latitude[i]!] as [number, number],
                  ),
                ),
              ),
            };
            const bytes = encodeObject(presentation.key, value);
            account(bytes.length);
            await atomic(objectPath(root, presentation.key), bytes);
          }
        }
        features = overviewFeatures(
          row.id,
          value.segments,
          crs,
          entry.kind,
          value.tunnel_segments,
        );
        entry.name = value.name || entry.name;
        entry.points = value.points;
        entry.segments = value.segments.length;
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "USER_INPUT")
          throw error;
        entry.error = error.message;
        entries.push(entry);
        progress({ completed: i + 1, total: rows.length, phase: "reading" });
        continue;
      }
      points += entry.points;
      const visible = new OverviewExtent(),
        tunnels = new OverviewExtent();
      visible.add(features.filter((f) => f.properties.gapReason !== "tunnel"));
      tunnels.add(features.filter((f) => f.properties.gapReason === "tunnel"));
      extent.include(visible);
      extent.include(tunnels);
      const chunk = Buffer.from(JSON.stringify(features));
      account(chunk.length);
      geometryBytes += chunk.length;
      const hash = digest(chunk);
      // Content-addressed storage also lets a forced rebuild repair a damaged fragment.
      await atomic(fragmentPath(root, hash), chunk);
      fragments.set(row.id, {
        key,
        hash,
        bytes: chunk.length,
        visible: visible.snapshot(),
        tunnels: tunnels.snapshot(),
      });
      entries.push(entry);
      progress({ completed: i + 1, total: rows.length, phase: "reading" });
    }
    if (points > LIMITS.points || geometryBytes > LIMITS.buildBytes)
      throw new AppError("TOOL", "轨迹库超过当前概览容量，保留上一版概览");
    db.exec("COMMIT");
    progress({
      completed: entries.length,
      total: entries.length,
      phase: "indexing",
    });
    const manifest: Manifest = {
      format: FORMAT,
      version,
      fingerprint: request.fingerprint,
      ...stamp,
      crs,
      createdAt: Date.now(),
      geometryBytes,
      fragments: Object.fromEntries(fragments),
      entries,
      bounds: extent.bounds(),
      summary: {
        entries: entries.length,
        valid: entries.filter((e) => !e.error).length,
        invalid: entries.filter((e) => e.error).length,
        points,
      },
    };
    const text = JSON.stringify(manifest);
    const manifestBytes = Buffer.byteLength(text);
    if (manifestBytes > LIMITS.buildBytes)
      throw new AppError("TOOL", "轨迹概览清单超过大小上限");
    account(manifestBytes);
    await writeFile(path.join(stage, "manifest.json"), text, { mode: 0o600 });
    await mkdir(path.join(root, "generations"), { recursive: true });
    await rename(stage, generation(root, version));
    return manifest;
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
    await rm(stage, { recursive: true, force: true });
  }
}
