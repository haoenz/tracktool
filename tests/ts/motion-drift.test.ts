import { expect, it } from "vitest";
import { detectSegmentDrift } from "../../dist/node/domain/presentation.js";
import type { TrackSegment } from "../../dist/node/domain/trackdata.js";
import { maxDeviationMeters } from "../../dist/node/shared/arc-distance.js";

type Sample = [seconds: number, east: number, north: number, kmh: number];
function track(rows: Sample[]): TrackSegment {
  return {
    kind: "gx:Track",
    geometry_id: "test",
    longitude: Float64Array.from(rows, (r) => r[1] / 111195),
    latitude: Float64Array.from(rows, (r) => r[2] / 111195),
    time_us: BigInt64Array.from(rows, (r) => BigInt(r[0]) * 1_000_000n),
    altitude: null,
    recorded_kmh: Float64Array.from(rows, (r) => r[3]),
  };
}
const approach: Sample[] = [
  [0, -25, 0, 3],
  [30, 0, 0, 3],
];
const still: Sample[] = [
  [40, 5, 0, 0],
  [80, 40, 0, 0],
  [120, 60, 0, 0],
  [160, 90, 0, 0],
];
const departure: Sample[] = [
  [200, 100, 0, 3],
  [230, 125, 0, 3],
];

it("reviews the entire stay across scattered fixes and an unconfirmed movement, retaining both anchors", () => {
  const s = track([
    ...approach,
    ...still,
    [170, 50, 110, 2],
    [179, 51, 111, 2],
    [181, 50, 100, 0],
    ...departure,
  ]);
  expect(detectSegmentDrift(s)).toEqual([{ start: 2, end: 9 }]);
  expect(detectSegmentDrift(s, { minPoints: 8 })).toEqual([]);
  expect(detectSegmentDrift(s, { minStaySeconds: 121 })).toEqual([]);
  expect(detectSegmentDrift(s, { radiusMeters: 120 })).toEqual([]);
  s.time_us![5] = s.time_us![5]! - 1n;
  expect(detectSegmentDrift(s)).toEqual([]);
});
it("measures deviation from the finite connection without limiting endpoint separation", () => {
  const s = track([...approach, ...still, ...departure]);
  expect(detectSegmentDrift(s)).toEqual([]);
  s.latitude[4] = 19 / 111195;
  expect(detectSegmentDrift(s)).toEqual([]);
  s.latitude[4] = 21 / 111195;
  expect(detectSegmentDrift(s)).toEqual([{ start: 2, end: 6 }]);
  s.latitude[4] = 0;
  s.longitude[4] = -25 / 111195;
  expect(detectSegmentDrift(s)).toEqual([{ start: 2, end: 6 }]);
});
it("does not count a jump into a pending departure and backdates a time-confirmed departure", () => {
  const s = track([...approach, ...still, [200, 0, 0, 3], [319, 1, 0, 3]]);
  expect(detectSegmentDrift(s)).toEqual([]);
  s.time_us![7] = 320_000_000n;
  expect(detectSegmentDrift(s)).toEqual([{ start: 2, end: 6 }]);
});
it("requires both confirmed transitions and resets across clock resets and hour-long gaps", () => {
  const event: Sample[] = [
    ...approach,
    ...still,
    [200, 0, 0, 3],
    [230, 25, 0, 3],
  ];
  expect(detectSegmentDrift(track(event.slice(1)))).toEqual([]);
  expect(detectSegmentDrift(track(event.slice(0, -1)))).toEqual([]);
  expect(detectSegmentDrift(track([...event, ...event]))).toEqual([
    { start: 2, end: 6 },
    { start: 10, end: 14 },
  ]);
  for (const gap of [-100, 3600]) {
    const s = track(event);
    s.time_us![6] = s.time_us![5]! + BigInt(gap) * 1_000_000n;
    s.time_us![7] = s.time_us![6]! + 30_000_000n;
    expect(detectSegmentDrift(s)).toEqual([]);
  }
});
it("falls back to SeqScan only for missing or unusable recorded speeds", () => {
  const s = track([0, 0, 0, 0, 90, 0].map((x, i) => [i * 40, x, 0, 3]));
  expect(detectSegmentDrift(s)).toEqual([]);
  for (const bad of [
    undefined,
    new Float64Array(2),
    Float64Array.of(1, 1, NaN, 1, 1, 1),
    Float64Array.of(1, -1, 1, 1, 1, 1),
  ])
    expect(detectSegmentDrift({ ...s, recorded_kmh: bad })).toEqual([
      { start: 4, end: 5 },
    ]);
});
it("handles coincident anchors, the antimeridian and ambiguous antipodes", () => {
  const measure = (end: number) =>
    maxDeviationMeters(1, 2, (i) => [i === 0 ? 179 : i === 1 ? 180 : end, 0]);
  expect(measure(-179)).toBeCloseTo(0);
  expect(measure(179)).toBeCloseTo(111195, 0);
  expect(measure(-1)).toBeNull();
});
