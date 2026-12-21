import { AppError } from "./errors.js";
import type { SampleSegment } from "./sample-codec.js";
import type { OverviewEntry } from "./overview.js";
import type { Position } from "./map.js";

export function sampleGeometry(
  tracks: SampleSegment[][],
  entry: OverviewEntry,
) {
  const raw = tracks.flat(),
    plan = entry.sampling;
  const fail = (): never => {
    throw new AppError("TOOL", "采样数据与显示配置不匹配");
  };
  if (
    !plan ||
    raw.reduce((n, s) => n + s.longitude.length, 0) !== plan.points ||
    new Set(plan.visible).size !== plan.visible.length
  )
    return fail();
  const visible = new Map<number, Position[]>();
  const segments = plan.visible.map((i) => {
    const s = raw[i] ?? fail();
    const line = Array.from(s.longitude, (x, j): Position => [
      x,
      s.latitude[j]!,
    ]);
    visible.set(i, line);
    return line;
  });
  const tunnel_segments: number[] = [];
  for (const [from, to] of plan.tunnels) {
    const a = visible.get(from)?.at(-1) ?? fail(),
      b = visible.get(to)?.[0] ?? fail();
    if (a[1] === b[1] && (Math.abs(a[1]) === 90 || (a[0] - b[0]) % 360 === 0))
      continue;
    tunnel_segments.push(segments.length);
    segments.push([a, b]);
  }
  if (
    segments.length !== entry.segments ||
    segments.reduce((n, s) => n + s.length, 0) !== entry.points
  )
    return fail();
  return { segments, tunnel_segments };
}
