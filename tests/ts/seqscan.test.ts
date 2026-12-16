import { expect, it } from "vitest";
import { detectSegmentDrift } from "../../dist/node/domain/presentation.js";
import type { TrackSegment } from "../../dist/node/domain/trackdata.js";

function track(meters: number[], seconds?: number[]): TrackSegment {
  return {
    kind: "gx:Track",
    geometry_id: "test",
    longitude: Float64Array.from(meters, (m) => m / 111320),
    latitude: new Float64Array(meters.length),
    time_us: BigInt64Array.from(
      meters,
      (_, i) => BigInt(seconds?.[i] ?? i * 40) * 1_000_000n,
    ),
    altitude: null,
  };
}

it("keeps the original boundaries of two prolonged excursions separated by a brief return", () => {
  const segment = track(
    [
      0, 0, 0, 0, 125, 125, 112, 102, 102, 8, 8, 8, 68, 68, 96, 96, 96, 96, 22,
      22, 19,
    ],
    [
      0, 40, 80, 120, 165, 187, 190, 192, 200, 357, 365, 374, 379, 381, 386,
      398, 437, 450, 623, 629, 798,
    ],
  );
  expect(detectSegmentDrift(segment)).toEqual([
    { start: 4, end: 9 },
    { start: 12, end: 18 },
  ]);
});

it("excludes the time away and honors the exact presence threshold down to the microsecond", () => {
  const segment = track([0, 0, 90, 0, 0], [0, 60, 300, 600, 660]);
  expect(detectSegmentDrift(segment)).toEqual([{ start: 2, end: 3 }]);
  segment.time_us![4] = 659_999_999n;
  expect(detectSegmentDrift(segment)).toEqual([]);
});

it("does not flag a transition to another established stay, an approach or an open departure", () => {
  const s = track([
    250, 0, 0, 0, 0, 50, 100, 100, 100, 100, 200, 100, 0, 0, 0, 0, 300,
  ]);
  expect(detectSegmentDrift(s)).toEqual([{ start: 10, end: 11 }]);
});

it("merges components when a bridge becomes dense, including earlier border points", () => {
  const s = track([0, 0, 0, 0, 33, 33, 17, 17, 0]);
  expect(detectSegmentDrift(s)).toEqual([]);
  expect(detectSegmentDrift(s, { radiusMeters: 10 })).toEqual([
    { start: 4, end: 8 },
  ]);
});

it("keeps separate runs across a clock reset and ignores a run without elapsed time", () => {
  expect(
    detectSegmentDrift(
      track(
        [0, 0, 0, 0, 70, 0, 0, 0, 0, 75, 0],
        [0, 40, 80, 120, 130, 0, 40, 80, 120, 130, 140],
      ),
    ),
  ).toEqual([{ start: 9, end: 10 }]);
  expect(
    detectSegmentDrift(track([0, 0, 0, 0, 90, 0], [0, 0, 0, 0, 0, 0])),
  ).toEqual([]);
});

it("finds neighbors across the antimeridian and near the pole", () => {
  const s = track([0, 0, 0, 0, 0, 0]);
  s.longitude.set([
    179.99995, -179.99995, 179.99995, -179.99995, 179.99, 179.99995,
  ]);
  expect(detectSegmentDrift(s)).toEqual([{ start: 4, end: 5 }]);
  s.latitude.fill(89.99995);
  s.latitude[4] = 89.99;
  s.longitude.set([0, 180, 90, -90, 0, 0]);
  expect(detectSegmentDrift(s)).toEqual([{ start: 4, end: 5 }]);
});

it("requires valid timed coordinates and meaningful SeqScan parameters", () => {
  const s = track([0, 0, 0, 0]);
  expect(() => detectSegmentDrift({ ...s, time_us: null })).toThrow(
    "完整的轨迹时间戳",
  );
  for (const options of [
    { minPoints: 1 },
    { minPoints: 2.5 },
    { radiusMeters: 0 },
    { minStaySeconds: -1 },
  ])
    expect(() => detectSegmentDrift(s, options)).toThrow("漂移检测参数无效");
  s.latitude[0] = 91;
  expect(() => detectSegmentDrift(s)).toThrow("无效坐标");
});
