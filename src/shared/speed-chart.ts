import type {
  AnalysisSample,
  TrackAnalysis,
  AnalysisMetric,
} from "./track-analysis.js";

export const MAX_PROFILE_PIXELS = 4096;
export type SpeedMode = "auto" | "derived";
export type ProfileAxis = "distance" | "time";
export type SpeedViewport = { axis: ProfileAxis; pixels: number };

export function metricRange(
  data: TrackAnalysis,
  metric: AnalysisMetric,
  full = false,
): [number, number] | undefined {
  if (metric === "speed") {
    const range = data.speed_range;
    return range ? [range.min, full ? range.full_max : range.max] : undefined;
  }
  let min = Infinity,
    max = -Infinity;
  for (const { altitude } of data.samples)
    if (altitude !== null) {
      min = Math.min(min, altitude);
      max = Math.max(max, altitude);
    }
  return min <= max ? [min, max] : undefined;
}

/** Track the full series, even when the renderer retains only a few observations. */
export class SpeedRange {
  private min = Infinity;
  private max = -Infinity;
  private normal = -Infinity;
  add(value: number, spike: boolean) {
    if (!Number.isFinite(value)) return;
    this.min = Math.min(this.min, value);
    this.max = Math.max(this.max, value);
    if (!spike) this.normal = Math.max(this.normal, value);
  }
  get range() {
    return this.min === Infinity
      ? null
      : {
          min: this.min,
          max: this.normal === -Infinity ? this.max : this.normal,
          full_max: this.max,
        };
  }
}

export function speedChartMaximum(
  samples: readonly Pick<AnalysisSample, "speed" | "speed_spike">[],
): number {
  const range = new SpeedRange();
  for (const sample of samples)
    if (sample.speed !== null) range.add(sample.speed, !!sample.speed_spike);
  return range.range?.max ?? 0;
}

export function profileExtent(data: TrackAnalysis, axis: ProfileAxis) {
  const extent =
    axis === "distance" ? data.distance_m : (data.elapsed_s ?? 0) * 1000;
  return extent > 0 ? extent : 1;
}

export function profilePosition(
  sample: AnalysisSample,
  axis: ProfileAxis,
  start: number | null,
) {
  return axis === "distance"
    ? sample.distance_m
    : (sample.time_ms ?? start ?? 0) - (start ?? 0);
}

/** M4, in source order. Start a fresh bucket for each continuous run, even within one pixel. */
export function m4Indices(
  count: number,
  pixels: number,
  extent: number,
  position: (i: number) => number,
  value: (i: number) => number | null,
  segment: (i: number) => number,
  emit: (i: number) => void,
) {
  let first = -1,
    last = -1,
    low = -1,
    high = -1,
    column = -1,
    previous = -1;
  function flush() {
    if (first < 0) return;
    emit(first);
    const a = Math.min(low, high),
      b = Math.max(low, high);
    if (a !== first && a !== last) emit(a);
    if (b !== first && b !== last && a !== b) emit(b);
    if (last !== first) emit(last);
    first = -1;
  }
  for (let i = 0; i < count; i++) {
    const v = value(i),
      s = segment(i);
    if (count <= pixels) {
      emit(i);
      continue;
    }
    if (v === null || !Number.isFinite(v)) {
      const gap = first >= 0;
      flush();
      if (gap || i === 0 || previous !== s) emit(i);
      previous = s;
      continue;
    }
    const next = Math.min(
      pixels - 1,
      Math.max(0, Math.floor((position(i) / extent) * pixels)),
    );
    if (previous !== s || next !== column) flush();
    if (first < 0) {
      first = low = high = i;
    } else {
      if (v < value(low)!) low = i;
      if (v > value(high)!) high = i;
    }
    last = i;
    column = next;
    previous = s;
  }
  flush();
}
