import { LruStore } from "./lru.js";
import type { Feature, LineString, Point } from "geojson";
import { AppError } from "./errors.js";
import { roundEven } from "./round.js";
import { displayCoordinate } from "./coordinates.js";
import type { Position, TrackGeoJSON } from "./map.js";
import type { OverviewCrs } from "./overview.js";

export const OVERVIEW_TILING = {
  extent: 8192,
  tolerance: 4,
  buffer: 128,
  maxZoom: 18,
  indexMaxZoom: 5,
  indexMaxPoints: 100000,
};
export interface DisplayProperties {
  trackId: string;
  kind: string;
  segmentId: string;
  part: number;
  role: "line" | "point";
  minLineZoom: number;
  gapReason?: "tunnel";
}
export type DisplayFeature = Feature<LineString | Point, DisplayProperties>;
export type ExtentSnapshot = {
  south: number;
  north: number;
  intervals: [number, number][];
};
export function project([x, y]: Position): Position {
  return [
    (x + 180) / 360,
    (1 - Math.log(Math.tan(Math.PI / 4 + (y * Math.PI) / 360)) / Math.PI) / 2,
  ];
}
function unproject([x, y]: Position): Position {
  return [
    x * 360 - 180,
    (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI,
  ];
}
/** Split in projected space, so added seam vertices stay on the original line. */
export function splitOverviewLine(coords: Position[]): Position[][] {
  let previous = project(coords[0]!),
    world = Math.floor(previous[0]);
  let part: Position[] = [[previous[0] - world, previous[1]]];
  const parts: Position[][] = [];
  for (let i = 1; i < coords.length; i++) {
    const current = project(coords[i]!);
    current[0] += roundEven(previous[0] - current[0]);
    while (current[0] < world || current[0] > world + 1) {
      const east = current[0] > world + 1,
        boundary = east ? world + 1 : world;
      const t = (boundary - previous[0]) / (current[0] - previous[0]);
      const y = previous[1] + t * (current[1] - previous[1]);
      const edge: Position = [east ? 1 : 0, y];
      const last = part.at(-1)!;
      if (last[0] !== edge[0] || last[1] !== edge[1]) part.push(edge);
      if (part.length > 1) parts.push(part.map(unproject));
      world += east ? 1 : -1;
      part = [[east ? 0 : 1, y]];
    }
    part.push([current[0] - world, current[1]]);
    previous = current;
  }
  if (part.length > 1) parts.push(part.map(unproject));
  return parts;
}
export function overviewFeatures(
  id: string,
  segments: Position[][],
  crs: OverviewCrs,
  kind = "Unknown",
  tunnelSegments: number[] = [],
): DisplayFeature[] {
  const result: DisplayFeature[] = [];
  const tunnels = new Set(tunnelSegments);
  for (const [s, raw] of segments.entries()) {
    if (
      !raw.length ||
      raw.some((p) => !p.every(Number.isFinite) || Math.abs(p[1]) > 85.05112878)
    )
      throw new AppError(
        "USER_INPUT",
        "轨迹包含空分段、无效坐标或超出 Web Mercator 纬度范围",
      );
    const coordinates = raw.map((p) => displayCoordinate(p, crs));
    const base = {
      kind,
      trackId: id,
      segmentId: `${id}:${s}`,
      part: 0,
      ...(tunnels.has(s) ? { gapReason: "tunnel" as const } : {}),
    };
    if (coordinates.length === 1) {
      const p = coordinates[0]!;
      result.push({
        type: "Feature",
        properties: { ...base, role: "point", minLineZoom: 25 },
        geometry: {
          type: "Point",
          coordinates: [((((p[0] + 180) % 360) + 360) % 360) - 180, p[1]],
        },
      });
      continue;
    }
    for (const [part, line] of splitOverviewLine(coordinates).entries()) {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const p of line) {
        const [x, y] = project(p);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
      const minLineZoom = Math.max(
        0,
        Math.min(
          25,
          Math.ceil(Math.log2(2 / (512 * Math.max(maxX - minX, maxY - minY)))),
        ),
      );
      const properties = { ...base, part, minLineZoom };
      result.push({
        type: "Feature",
        properties: { ...properties, role: "line" },
        geometry: { type: "LineString", coordinates: line },
      });
      if (minLineZoom > 0)
        result.push({
          type: "Feature",
          properties: { ...properties, role: "point" },
          geometry: { type: "Point", coordinates: line[0]! },
        });
    }
  }
  if (!result.length) throw new AppError("USER_INPUT", "轨迹没有可显示的几何");
  return result;
}
export function detailGeometry(
  id: string,
  object: { segments: Position[][]; tunnel_segments?: number[] },
): TrackGeoJSON {
  return {
    type: "FeatureCollection",
    features: object.segments.map((segment, i) => ({
      type: "Feature",
      properties: {
        trackId: id,
        ...(object.tunnel_segments?.includes(i) ? { gapReason: "tunnel" } : {}),
      },
      geometry:
        segment.length === 1
          ? { type: "MultiPoint", coordinates: segment }
          : {
              type: "MultiLineString",
              coordinates: splitOverviewLine(segment),
            },
    })),
  };
}

type FragmentBounds = {
  top: number;
  bottom: number;
  intervals: ExtentSnapshot["intervals"];
};
export const projected = (
  extent?: ExtentSnapshot,
): FragmentBounds | undefined =>
  extent && {
    top: Math.max(0, project([0, extent.north])[1]),
    bottom: Math.min(1, project([0, extent.south])[1]),
    intervals: extent.intervals,
  };
export type TileFragment = {
  hash: string;
  visible?: FragmentBounds;
  tunnels?: FragmentBounds;
};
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
export function intersectTile<T extends TileFragment>(
  fragments: T[],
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

// A child tile including its buffer fits inside the buffered parent.
// Keeping the original order also keeps encoded feature IDs deterministic.
export function createTileLookup<T extends TileFragment>(fragments: T[]) {
  const buckets = new LruStore<string, T[]>(
    128,
    100_000,
    (rows) => rows.length,
  );
  function lookup(z: number, x: number, y: number): T[] {
    if (!z) return fragments;
    const key = z + "/" + x + "/" + y;
    const hit = buckets.get(key);
    if (hit) return hit;
    const parentZoom = Math.floor((z - 1) / 4) * 4;
    const scale = 2 ** (z - parentZoom);
    const parent = lookup(
      parentZoom,
      Math.floor(x / scale),
      Math.floor(y / scale),
    );
    const rows = intersectTile(parent, z, x, y);
    buckets.set(key, rows);
    return rows;
  }
  return lookup;
}

/** Cover actual line intervals, not just endpoints, and allow east > 180. */
export class OverviewExtent {
  private intervals: [number, number][] = [];
  private south = Infinity;
  private north = -Infinity;
  include(other: OverviewExtent) {
    this.south = Math.min(this.south, other.south);
    this.north = Math.max(this.north, other.north);
    for (const interval of other.intervals) this.intervals.push(interval);
  }
  includeSnapshot(snapshot?: ExtentSnapshot) {
    if (!snapshot) return;
    this.south = Math.min(this.south, snapshot.south);
    this.north = Math.max(this.north, snapshot.north);
    for (const interval of snapshot.intervals) this.intervals.push(interval);
  }
  add(features: DisplayFeature[]) {
    for (const f of features) {
      const coords =
        f.geometry.type === "Point"
          ? [f.geometry.coordinates]
          : f.geometry.coordinates;
      let west = Infinity,
        east = -Infinity;
      for (const p of coords) {
        west = Math.min(west, p[0]!);
        east = Math.max(east, p[0]!);
        this.south = Math.min(this.south, p[1]!);
        this.north = Math.max(this.north, p[1]!);
      }
      this.intervals.push([west, east]);
    }
  }
  snapshot(): ExtentSnapshot | undefined {
    const merged: [number, number][] = [];
    for (const span of this.intervals.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
      else merged.push([...span]);
    }
    if (merged.length)
      return { intervals: merged, south: this.south, north: this.north };
  }
  bounds(): [number, number, number, number] | null {
    const merged = this.snapshot()?.intervals;
    if (!merged) return null;
    let gap = -1,
      west = -180,
      east = 180;
    for (let i = 0; i < merged.length; i++) {
      const a = merged[i]!,
        b = merged[(i + 1) % merged.length]!;
      const next = b[0] + (i === merged.length - 1 ? 360 : 0);
      if (next - a[1] > gap) {
        gap = next - a[1];
        west = b[0];
        east = a[1] + (a[1] < b[0] ? 360 : 0);
      }
    }
    return [west, this.south, east, this.north];
  }
}

export function fragmentBounds(
  fragments: Record<
    string,
    { visible?: ExtentSnapshot; tunnels?: ExtentSnapshot }
  >,
  ids: string[],
  showTunnels: boolean,
) {
  const selected = new OverviewExtent();
  for (const id of ids) {
    const track = Object.hasOwn(fragments, id) && fragments[id];
    if (!track)
      throw new AppError(
        "USER_INPUT",
        "部分可见轨迹已更新，请刷新轨迹库后重试",
      );
    selected.includeSnapshot(track.visible);
    if (showTunnels) selected.includeSnapshot(track.tunnels);
  }
  return selected.bounds();
}
