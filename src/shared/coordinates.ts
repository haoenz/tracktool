import coordinateModule from "gcoord";
import { gcj02Region as ring } from "./gcj02-region.js";
import type { Position } from "./map.js";

// gcoord's CommonJS default works in Node and the browser; its declarations
// expose a different default shape under NodeNext than under Bundler resolution.
const gcoord = coordinateModule as unknown as {
  transform(position: number[], from: string, to: string): number[];
  GCJ02: string;
  WGS84: string;
};

// Index edges by latitude so even per-pixel raster reprojection only visits
// the few edges that can cross a horizontal ray from the point.
const band = (lat: number) => Math.floor(lat * 20);
interface Edge {
  south: number;
  north: number;
  x: number;
  slope: number;
}
const edges = new Map<number, Edge[]>();
for (let i = 0; i < ring.length; i += 2) {
  const j = (i + 2) % ring.length;
  const y1 = ring[i + 1]!,
    y2 = ring[j + 1]!;
  if (y1 === y2) continue;
  const edge = {
    south: Math.min(y1, y2),
    north: Math.max(y1, y2),
    x: y1 < y2 ? ring[i]! : ring[j]!,
    slope: (ring[j]! - ring[i]!) / (y2 - y1),
  };
  for (let row = band(edge.south); row <= band(edge.north); row++) {
    const bucket = edges.get(row);
    if (bucket) bucket.push(edge);
    else edges.set(row, [edge]);
  }
}

function usesGcj02(lon: number, lat: number) {
  const candidates = edges.get(band(lat));
  if (!candidates || lon < 73 || lon > 135) return false;
  let inside = false;
  for (const { south, north, x, slope } of candidates) {
    // Half-open intervals count a crossing at a shared vertex only once.
    if (lat < south || lat >= north) continue;
    if (lon < x + (lat - south) * slope) inside = !inside;
  }
  return inside;
}

/** Canonical data stays WGS84; retain the world offset at the display boundary. */
export function displayCoordinate(
  position: Position,
  crs: string,
  inverse = false,
): Position {
  if (crs !== "gcj02") return [...position];
  const [lon, lat] = position;
  const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  // gcoord itself uses a bounding box that includes parts of Japan and Korea.
  if (!usesGcj02(wrapped, lat)) return [...position];
  const shifted = inverse
    ? gcoord.transform([wrapped, lat], gcoord.GCJ02, gcoord.WGS84)
    : gcoord.transform([wrapped, lat], gcoord.WGS84, gcoord.GCJ02);
  return [shifted[0]! + lon - wrapped, shifted[1]!];
}
