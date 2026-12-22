import { displayPlan } from "./display-plan.js";
import { distance } from "./distance.js";
import { AppError } from "./errors.js";
import type { SampleSegment } from "./sample-codec.js";
import type { OverviewEntry } from "./overview.js";
import type { Position } from "./map.js";

export function sampleGeometry(
  tracks: SampleSegment[][],
  entry: OverviewEntry,
  keepAltitude = false,
) {
  const raw = tracks.flat(),
    plan = entry.sampling;
  const fail = (): never => {
    throw new AppError("TOOL", "采样数据与显示配置不匹配");
  };
  if (
    !plan ||
    raw.reduce((n, s) => n + s.longitude.length, 0) !== plan.points ||
    plan.order.length !== raw.length ||
    new Set(plan.order).size !== raw.length ||
    plan.order.some((i) => !raw[i])
  )
    return fail();
  const visible = new Map<number, Position[]>();
  const resolved = displayPlan(
    plan.order,
    plan.ignored,
    plan.tunnels.map(([from, to]) => ({ from, to })),
  );
  const segments = resolved.visible.map((i) => {
    const s = raw[i] ?? fail();
    const line = Array.from(s.longitude, (x, j): Position => [
      x,
      s.latitude[j]!,
    ]);
    visible.set(i, line);
    return line;
  });
  const tunnel_segments: number[] = [];
  for (const { from, to } of resolved.edges) {
    const a = visible.get(from)?.at(-1) ?? fail(),
      b = visible.get(to)?.[0] ?? fail();
    if (!distance(a, b)) continue;
    tunnel_segments.push(segments.length);
    segments.push([a, b]);
  }
  if (
    segments.length !== entry.segments ||
    segments.reduce((n, s) => n + s.length, 0) !== entry.points
  )
    return fail();
  // Connections have no recorded samples and follow the visible lines.
  const altitudes = keepAltitude
    ? resolved.visible.map((i) => raw[i]!.altitude)
    : undefined;
  return { segments, tunnel_segments, ...(altitudes && { altitudes }) };
}
