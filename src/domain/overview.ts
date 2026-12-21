import type {
  DisplayFeature,
  ExtentSnapshot,
} from "../shared/overview-geometry.js";
export * from "../shared/overview-geometry.js";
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
