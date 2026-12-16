import type { DriftOptions, PointRange } from "../shared/track-edit.js";
import { distance } from "./kml-edit.js";
import type { TrackSegment } from "./trackdata.js";

type Cluster = { members: Fix[]; presence: bigint };
type Cell = { fixes: Fix[]; nonCore: number; repeats: number };
type Fix = {
  index: number;
  position: [number, number];
  x: number;
  y: number;
  z: number;
  cell: Cell;
  count: number;
  cluster?: Cluster;
};

// Index a sphere below both WGS84 radii of curvature. Chord distance is
// a lower bound, including at the antimeridian and poles. Half-radius cells
// are small enough that all core points in one cell are connected.
const R = 6_330_000;
const RAD = Math.PI / 180;

class Context {
  private readonly cells = new Map<string, Cell>();
  private readonly fixes: Fix[] = [];

  constructor(
    private readonly start: number,
    private readonly segment: TrackSegment,
    private readonly options: DriftOptions,
  ) {}

  private nearby(p: Fix): Fix[] {
    const { radiusMeters: r, minPoints: k } = this.options;
    const neighbors: Fix[] = [];
    for (let x = Math.floor(p.x) - 2; x <= Math.floor(p.x) + 2; x++)
      for (let y = Math.floor(p.y) - 2; y <= Math.floor(p.y) + 2; y++)
        for (let z = Math.floor(p.z) - 2; z <= Math.floor(p.z) + 2; z++) {
          const cell = this.cells.get(`${x},${y},${z}`);
          if (!cell) continue;
          for (const q of cell.fixes) {
            if (p === q) continue;
            if (cell !== p.cell) {
              const chord2 =
                (p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (p.z - q.z) ** 2;
              if (chord2 > 4 || distance(p.position, q.position) > r) continue;
            }
            neighbors.push(q);
            // Once density is established we only need one representative
            // per fully core cell. Never skip a potential core promotion.
            if (!cell.nonCore && neighbors.length >= k - 1) break;
          }
        }
    return neighbors;
  }

  private add(group: Cluster, p: Fix) {
    const t = this.segment.time_us!;
    const i = p.index,
      local = i - this.start;
    // Only consecutive visits contribute to presence. A later core
    // promotion can fill a hole between two already assigned points.
    if (this.fixes[local - 1]?.cluster === group)
      group.presence += t[i]! - t[i - 1]!;
    if (this.fixes[local + 1]?.cluster === group)
      group.presence += t[i + 1]! - t[i]!;
    group.members.push(p);
    p.cluster = group;
  }

  private promote(p: Fix, neighbors: Fix[]) {
    p.cell.nonCore--;
    let group = p.cluster ?? { members: [], presence: 0n };
    if (!p.cluster) this.add(group, p);
    for (const q of neighbors) {
      if (!q.cluster) this.add(group, q);
      else if (q.count >= this.options.minPoints && q.cluster !== group) {
        // A shared border alone must not join two density components.
        let other = q.cluster;
        if (other.members.length > group.members.length)
          [other, group] = [group, other];
        for (const m of other.members) this.add(group, m);
      }
    }
  }

  insert(index: number): Fix {
    const lon = this.segment.longitude[index]!,
      lat = this.segment.latitude[index]!;
    const scale = (2 * R) / this.options.radiusMeters;
    const xy = scale * Math.cos(lat * RAD);
    const x = xy * Math.cos(lon * RAD),
      y = xy * Math.sin(lon * RAD),
      z = scale * Math.sin(lat * RAD);
    const key = `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
    let cell = this.cells.get(key);
    if (!cell) {
      cell = { fixes: [], nonCore: 0, repeats: 0 };
      this.cells.set(key, cell);
    }
    const p: Fix = { index, position: [lon, lat], x, y, z, cell, count: 1 };
    this.fixes.push(p);
    const k = this.options.minPoints;
    const previous = cell.fixes.at(-1);
    if (
      previous &&
      previous.position[0] === lon &&
      previous.position[1] === lat
    ) {
      // Once K identical fixes are indexed, another cannot promote a
      // neighbor or connect new clusters. Keep its time and index only.
      if (cell.repeats >= k) {
        this.add(previous.cluster!, p);
        return p;
      }
      cell.repeats++;
    } else cell.repeats = 1;
    const neighbors = this.nearby(p);
    cell.fixes.push(p);
    cell.nonCore++;
    for (const q of neighbors) {
      if (q.count < k && ++q.count === k) this.promote(q, this.nearby(q));
    }
    p.count += neighbors.length;
    if (p.count >= k) this.promote(p, neighbors);
    else if (!p.cluster) {
      const core = neighbors.find((q) => q.count >= k);
      if (core) this.add(core.cluster!, p);
    }
    return p;
  }

  excursions(active: Fix, output: PointRange[]) {
    let last: number | undefined;
    for (const p of this.fixes) {
      if (p.cluster !== active.cluster) continue;
      if (last !== undefined && last + 1 < p.index)
        output.push({ start: last + 1, end: p.index });
      last = p.index;
    }
  }
}

// Damiani et al. (2018), SeqScan, Algorithm 1. An absence remains
// provisional until the active stay expands or another stay qualifies.
export function seqScan(
  segment: TrackSegment,
  options: DriftOptions,
): PointRange[] {
  const times = segment.time_us!;
  if (times.length <= options.minPoints) return [];
  const minimum = BigInt(options.minStaySeconds) * 1_000_000n;
  const ranges: PointRange[] = [];
  let current: { context: Context; seed: Fix } | undefined;
  let pool: Context | undefined;
  for (let i = 0; i < times.length; i++) {
    if (i && times[i]! < times[i - 1]!) {
      current?.context.excursions(current.seed, ranges);
      current = undefined;
      pool = undefined;
    }
    if (current && current.context.insert(i).cluster === current.seed.cluster) {
      pool = undefined;
      continue;
    }
    pool ??= new Context(i, segment, options);
    const point = pool.insert(i);
    if (point.cluster && point.cluster.presence >= minimum) {
      current?.context.excursions(current.seed, ranges);
      current = { context: pool, seed: point };
      pool = undefined;
    }
  }
  current?.context.excursions(current.seed, ranges);
  return ranges;
}
