import type { TrackAnalysis } from "../shared/track-analysis.js";
import {
  m4Indices,
  profileExtent,
  type SpeedViewport,
} from "../shared/speed-chart.js";
import { AppError } from "./errors.js";
import type { TrackSegment } from "./trackdata.js";

// Pathological fragmentation can otherwise turn a single chart into millions of SVG paths.
export const MAX_SPEED_SAMPLES = 32768;

/** Store numeric columns until the global extent is known. Materialize only selected observations. */
export class SpeedProfile {
  private distances: Float64Array;
  private speeds: Float64Array;
  private segments: Uint32Array;
  private spikes: Uint8Array;
  private offsets: number[] = [];
  constructor(count: number) {
    this.distances = new Float64Array(count);
    this.speeds = new Float64Array(count);
    this.segments = new Uint32Array(count);
    this.spikes = new Uint8Array(count);
  }
  add(
    global: number,
    segment: number,
    index: number,
    distance: number,
    speed: number,
  ) {
    if (!index) this.offsets[segment] = global;
    this.distances[global] = distance;
    this.speeds[global] = speed;
    this.segments[global] = segment;
  }
  flag(global: number) {
    this.spikes[global] = 1;
  }
  render(
    data: TrackAnalysis,
    segments: TrackSegment[],
    viewport: SpeedViewport,
  ) {
    const { pixels, axis } = viewport;
    if (axis === "time" && !data.time_complete)
      throw new AppError("USER_INPUT", "时间记录不完整，请按里程查看速度");
    const segment = (i: number) => this.segments[i]!;
    const local = (i: number) => i - this.offsets[segment(i)]!;
    const time = (i: number) => {
      const us = segments[segment(i)]!.time_us?.[local(i)];
      return us === undefined ? null : Number(us) / 1000;
    };
    m4Indices(
      this.speeds.length,
      pixels,
      profileExtent(data, axis),
      (i) =>
        axis === "distance" ? this.distances[i]! : time(i)! - data.start_ms!,
      (i) => this.speeds[i]!,
      segment,
      (i) => {
        if (data.samples.length >= MAX_SPEED_SAMPLES)
          throw new AppError("USER_INPUT", "速度曲线断点过多，无法完整绘制");
        const s = segments[segment(i)]!,
          j = local(i),
          alt = s.altitude?.[j];
        data.samples.push({
          segment: segment(i),
          longitude: s.longitude[j]!,
          latitude: s.latitude[j]!,
          distance_m: this.distances[i]!,
          time_ms: time(i),
          altitude: alt !== undefined && Number.isFinite(alt) ? alt : null,
          speed: Number.isFinite(this.speeds[i]) ? this.speeds[i]! : null,
          ...(this.spikes[i] ? { speed_spike: true } : {}),
        });
      },
    );
    data.sampled = data.samples.length < data.points;
  }
}
