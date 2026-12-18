import { maxDeviationMeters } from "../shared/arc-distance.js";
import type { DriftOptions, PointRange } from "../shared/track-edit.js";
import { distance } from "./kml-edit.js";
import type { TrackSegment } from "./trackdata.js";

const noDataUs = 3600n * 1_000_000n;

/**
 * Based on Traccar's legacy motion confirmation rules (MotionProcessor).
 * Only confirmed transitions bound a stay. A brief positive speed pulse
 * cancels itself on the next zero without breaking an established stay.
 */
export function motionDrift(
  segment: TrackSegment,
  speeds: Float64Array,
  { radiusMeters, minPoints, minStaySeconds }: DriftOptions,
): PointRange[] {
  const times = segment.time_us!;
  const threshold = BigInt(minStaySeconds) * 1_000_000n;
  const point = (i: number): [number, number] => [
    segment.longitude[i]!,
    segment.latitude[i]!,
  ];
  const ranges: PointRange[] = [];
  let moving = false;
  let pending: number | undefined;
  let traveled = 0;
  let stay: number | undefined;
  for (let i = 0; i < times.length; i++) {
    const time = times[i]!;
    if (i && (time < times[i - 1]! || time - times[i - 1]! >= noDataUs)) {
      moving = false;
      pending = stay = undefined;
    }
    const inMotion = speeds[i]! > 0;
    if (inMotion === moving) {
      pending = undefined;
      continue;
    }
    if (pending === undefined) {
      pending = i;
      traveled = 0;
      continue;
    }
    // Exclude the jump from the last stationary fix to the first moving fix.
    if (inMotion && time > times[i - 1]!)
      traveled += distance(point(i - 1), point(i));
    if (time - times[pending]! < threshold && traveled < radiusMeters) continue;

    moving = inMotion;
    const boundary = pending;
    pending = undefined;
    if (!moving) {
      stay = boundary;
    } else if (stay !== undefined) {
      // Score the whole event once, keeping the two flanking fixes.
      if (
        boundary - stay >= minPoints &&
        (maxDeviationMeters(stay, boundary, point) ?? 0) > radiusMeters
      )
        ranges.push({ start: stay, end: boundary });
      stay = undefined;
    }
  }
  return ranges;
}
