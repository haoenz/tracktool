import type { Position } from "./map.js";
import type { OverviewEntry, OverviewCrs } from "./overview.js";
import type { ExtentSnapshot } from "./overview-geometry.js";
import { AppError } from "./errors.js";

export const batchLimit = 64;
export const pointLimit = 200_000;
export interface GeometryCatalog {
  snapshot?: string;
  version: string;
  archiveId: string;
  crs: OverviewCrs;
  entries: OverviewEntry[];
  fragments: Record<
    string,
    { visible?: ExtentSnapshot; tunnels?: ExtentSnapshot }
  >;
}
// Business identity excludes projection, publication IDs and timestamps.
export function snapshotInput(archiveId: string, entries: OverviewEntry[]) {
  return JSON.stringify([
    archiveId,
    entries.map((e) => [
      e.id,
      e.entry,
      e.name,
      e.kind,
      e.date,
      e.tags,
      e.sha256,
      e.start_time_us,
      e.distance_m,
      e.points,
      e.segments,
      e.error,
      e.sampling?.points,
      e.sampling?.order,
      e.sampling?.ignored,
      e.sampling?.tunnels,
    ]),
  ]);
}
type Geometry = { segments: Position[][]; tunnel_segments?: number[] };

function invalid(): never {
  throw new AppError("TOOL", "轨迹几何缓存格式无效");
}
function put(bytes: number[], n: number) {
  if (!Number.isSafeInteger(n) || n < 0) invalid();
  while (n >= 128) {
    bytes.push((n % 128) + 128);
    n = Math.floor(n / 128);
  }
  bytes.push(n);
}

// Keep the usually-zero IEEE 754 residuals together for gzip. The integer
// grid is only a predictor, never a change to the archived coordinates.
export function packGeometry(object: Geometry, version: 1 | 2 = 1) {
  const deltas: number[] = [version],
    residual: number[] = [];
  const value = new Float64Array(1),
    bits = new BigInt64Array(value.buffer);
  const tunnels = new Set(object.tunnel_segments);
  put(deltas, object.segments.length);
  for (const [i, segment] of object.segments.entries()) {
    put(deltas, segment.length * 2 + Number(tunnels.has(i)));
    const prev = [0, 0],
      velocity = [0, 0];
    for (const [index, point] of segment.entries())
      for (const axis of [0, 1] as const) {
        const x = point[axis],
          n = Math.round(x * 1e7) || 0,
          step = n - prev[axis]!,
          dx = step - velocity[axis]!;
        if (version === 2 && index > 0) velocity[axis] = step;
        prev[axis] = n;
        put(deltas, dx >= 0 ? dx * 2 : -dx * 2 - 1);
        value[0] = n / 1e7;
        if (Object.is(x, value[0])) {
          residual.push(0);
          continue;
        }
        const base = bits[0]!;
        value[0] = x;
        const r = bits[0]! - base;
        let t = r < 0n ? -r * 2n - 1n : r * 2n;
        while (t >= 128n) {
          residual.push(Number(t % 128n) + 128);
          t >>= 7n;
        }
        residual.push(Number(t));
      }
  }
  return Uint8Array.from(deltas.concat(residual));
}

export function unpackGeometry(
  bytes: Uint8Array,
  entry: Pick<OverviewEntry, "points" | "segments">,
  version: 1 | 2 = 1,
): Geometry {
  let pos = 0;
  const byte = () => bytes[pos++] ?? invalid();
  function read() {
    let n = 0;
    for (let shift = 0; shift <= 49; shift += 7) {
      const b = byte();
      n += (b % 128) * 2 ** shift;
      if (b < 128) return Number.isSafeInteger(n) ? n : invalid();
    }
    return invalid();
  }
  if (
    byte() !== version ||
    read() !== entry.segments ||
    entry.points > pointLimit
  )
    invalid();
  const segments: Position[][] = [],
    tunnel_segments: number[] = [];
  let count = 0;
  for (let i = 0; i < entry.segments; i++) {
    const header = read(),
      length = Math.floor(header / 2);
    count += length;
    if (!length || count > entry.points) invalid();
    if (header % 2) tunnel_segments.push(i);
    const line: Position[] = [],
      prev: Position = [0, 0],
      velocity: Position = [0, 0];
    for (let j = 0; j < length; j++) {
      for (const axis of [0, 1] as const) {
        const v = read();
        const step = velocity[axis] + (v % 2 ? -(v + 1) / 2 : v / 2);
        if (version === 2 && j > 0) velocity[axis] = step;
        prev[axis] += step;
        if (!Number.isSafeInteger(prev[axis])) invalid();
      }
      line.push([prev[0] / 1e7, prev[1] / 1e7]);
    }
    segments.push(line);
  }
  if (count !== entry.points) invalid();
  const value = new Float64Array(1),
    bits = new BigInt64Array(value.buffer);
  for (const line of segments)
    for (const point of line)
      for (const axis of [0, 1] as const) {
        if (bytes[pos] === 0) {
          pos++;
          continue;
        }
        let t = 0n;
        for (let shift = 0n; ; shift += 7n) {
          if (shift > 63n) invalid();
          const b = byte();
          t += BigInt(b % 128) << shift;
          if (b < 128) break;
        }
        value[0] = point[axis];
        bits[0] = bits[0]! + (t % 2n ? -(t + 1n) / 2n : t / 2n);
        if (!Number.isFinite(value[0])) invalid();
        point[axis] = value[0]!;
      }
  if (pos !== bytes.length) invalid();
  return { segments, tunnel_segments };
}

// Each length-prefixed gzip member can go straight into IndexedDB.
export function splitBatch(data: ArrayBuffer, count: number) {
  const view = new DataView(data);
  let pos = 0;
  const result: ArrayBuffer[] = [];
  for (let i = 0; i < count; i++) {
    if (pos + 4 > data.byteLength) invalid();
    const length = view.getUint32(pos, true);
    pos += 4;
    if (!length || pos + length > data.byteLength) invalid();
    result.push(data.slice(pos, pos + length));
    pos += length;
  }
  if (pos !== data.byteLength) invalid();
  return result;
}
