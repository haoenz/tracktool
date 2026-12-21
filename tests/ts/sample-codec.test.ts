import { it, expect } from "vitest";
import {
  encodeSamples,
  decodeSamples,
} from "../../dist/node/shared/sample-codec.js";
import { encodeTrackSamples } from "../../dist/node/infrastructure/overview/samples.js";
const segment = {
  type: 1,
  longitude: Float64Array.of(-0, 179.1234567890123, -179),
  latitude: Float64Array.of(20, 20, 21),
  time: BigInt64Array.of(-(1n << 63n), (1n << 63n) - 1n, 0n),
  altitude: Float64Array.of(-0, NaN, -13.123456789012),
  fields: [{ field: "读数", rows: ["0", "0.000", "1,a"] }],
};
it("round trips nested samples, sparse heights, signed zero and int64 extremes", () => {
  const source = [
    [segment, { ...segment, type: 0, time: null, altitude: null, fields: [] }],
    [segment],
  ];
  const buffer = encodeSamples(source);
  expect(decodeSamples(buffer)).toEqual(source);
  expect(decodeSamples(buffer, "coordinates")[0]![0]).toEqual({
    ...segment,
    time: null,
    altitude: null,
    fields: [],
  });
  expect(decodeSamples(buffer, "analysis")[0]![0]).toEqual({
    ...segment,
    fields: [],
  });
  for (const bad of [
    buffer.slice(1),
    buffer.slice(0, -1),
    buffer.slice().fill(255, 2, 3),
    buffer.slice().fill(255, 3, 7),
  ])
    expect(() => decodeSamples(bad)).toThrow();
  expect(() =>
    encodeSamples([[{ ...segment, fields: [{ field: "a", rows: [] }] }]]),
  ).toThrow();
});
it("does not retransmit identical samples after changing names, IDs or tags", () => {
  const source = (label: string, end: number) =>
    Buffer.from(
      `<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${label}</name><ExtendedData><Data name="TrackTags"><value>${label}</value></Data></ExtendedData><Placemark><LineString id="${label}"><coordinates>1,2 3,${end}</coordinates></LineString></Placemark></Document></kml>`,
    );
  expect(encodeTrackSamples(source("a", 4))).toEqual(
    encodeTrackSamples(source("b", 4)),
  );
  expect(encodeTrackSamples(source("a", 4))).not.toEqual(
    encodeTrackSamples(source("a", 5)),
  );
});
