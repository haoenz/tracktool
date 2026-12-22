import type { OverviewEntry } from "../../shared/overview.js";
import type Database from "better-sqlite3";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import { distance } from "../../domain/kml-edit.js";
import { detailGeometry } from "../../shared/overview-geometry.js";
export { detailGeometry };
import { pointCount, type TrackData } from "../../domain/trackdata.js";

import {
  overviewDate,
  type CurrentOverviewDetail,
} from "../../shared/overview.js";
import { rawObject } from "../archive/database.js";
import { readPresentation, displayed } from "../archive/presentation.js";
import { currentEntry } from "../archive/versions.js";
import { deserialize, PARSER_VERSION } from "../track-index.js";
import { withDocument } from "../xml/document.js";
import { readTrackData } from "../xml/trackdata.js";
import { openSource, stampIn, type Coordinates } from "./files.js";
import { LIMITS } from "./types.js";

export function readIndexedTrack(db: Database.Database) {
  const indexed = db.prepare(
    "SELECT geometry FROM kml_index WHERE sha256=? AND parser_version=? AND status='ok'",
  );

  return (sha256: string) => {
    let data;
    const cached = indexed.get(sha256, PARSER_VERSION) as
      { geometry: Buffer | null } | undefined;
    if (cached?.geometry)
      try {
        data = deserialize(cached.geometry);
      } catch {
        /* A corrupt index must not block a read from the original KML. */
      }
    return (
      data ?? withDocument(rawObject(db, sha256), (doc) => readTrackData(doc))
    );
  };
}

function segmentsOf(data: TrackData) {
  return data.tracks.flatMap((t) =>
    t.segments.map((s) =>
      Array.from(
        s.longitude,
        (x, i) => [x, s.latitude[i]!] as [number, number],
      ),
    ),
  );
}

function metadata(data: TrackData) {
  let total = 0;
  for (const track of data.tracks)
    for (const { longitude, latitude } of track.segments)
      for (let i = 1; i < longitude.length; i++)
        total += distance(
          [longitude[i - 1]!, latitude[i - 1]!],
          [longitude[i]!, latitude[i]!],
        );
  // The first point in track order, even when later timestamps go backwards.
  const first = data.tracks
    .flatMap((t) => t.segments)
    .find((s) => s.longitude.length > 0)?.time_us?.[0];
  return {
    name: data.name,
    tags: data.track_tags,
    start_time_us: first?.toString() ?? null,
    date:
      first === undefined
        ? ""
        : new Date(Math.floor(Number(first) / 1000) + 8 * 3600_000)
            .toISOString()
            .slice(0, 10),
    distance_m: total,
  };
}

// Display paths may include synthetic tunnels. Keep statistics from the source.
export function coordinateData(
  data: TrackData,
  original?: Coordinates,
): Coordinates {
  return {
    ...(original ?? metadata(data)),
    points: pointCount(data),
    segments: segmentsOf(data),
  };
}

export function tunnelIndices({ view }: ReturnType<typeof displayed>) {
  return view.connections.map((_, i) => view.segments.length + i);
}

// Read the same immutable content and presentation as the builder, without waiting
// for the rest of the archive or writing into the overview cache.
export function currentDetail(
  source: string,
  id: string,
): CurrentOverviewDetail {
  const db = openSource(source);
  try {
    db.exec("BEGIN");
    const stamp = stampIn(db);
    const entry = currentEntry(db, id);
    if (entry.state !== "active")
      throw new AppError("USER_INPUT", "轨迹已不在当前轨迹库中");
    const presentation = readPresentation(db, {
      ...entry,
      archive_id: stamp.archiveId,
      entry: entry.path,
    });
    const data = readIndexedTrack(db)(entry.sha256);
    db.exec("COMMIT");
    const display = displayed(
      data,
      presentation.segments,
      presentation.settings,
    );
    const raw = metadata(data);
    const points = pointCount(display.data);
    return {
      ...stamp,
      crs: "wgs84",
      entry: {
        id,
        entry: entry.path,
        name: raw.name || path.posix.basename(entry.path),
        kind: entry.category ?? "Unknown",
        date: raw.date || overviewDate(entry.filename_date),
        start_time_us: raw.start_time_us ?? undefined,
        tags: raw.tags,
        distance_m: raw.distance_m,
        sha256: entry.sha256,
        display_key: presentation.key,
        sampling: sampleLayout(presentation),
        points,
        segments:
          display.view.segments.length + display.view.connections.length,
      },
      geometry:
        points <= LIMITS.detailPoints
          ? detailGeometry(id, {
              segments: segmentsOf(display.data),
              tunnel_segments: tunnelIndices(display),
            })
          : null,
    };
  } finally {
    db.close();
  }
}

export function sampleLayout(
  presentation: ReturnType<typeof readPresentation>,
): OverviewEntry["sampling"] {
  const { segments, settings } = presentation;
  const ordinals = new Map(segments.map((s) => [s.segment_id, s.ordinal]));

  const rawPoints = segments.reduce((sum, s) => sum + s.point_count, 0);
  if (rawPoints)
    return {
      points: rawPoints,
      order: settings.order.map((id) => ordinals.get(id)!),
      ignored: settings.ignored.map((id) => ordinals.get(id)!),
      tunnels: settings.gaps
        .filter((g) => g.reason === "tunnel")
        .map((g) => [ordinals.get(g.from)!, ordinals.get(g.to)!]),
    };
}
