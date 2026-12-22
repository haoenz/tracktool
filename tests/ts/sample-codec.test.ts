import { analyzeSamples } from "../../dist/node/shared/analyze-samples.js";
import { sampleGeometry } from "../../dist/node/shared/sample-geometry.js";
import { analyzeTrack } from "../../dist/node/domain/track-analysis.js";
import { withDocument } from "../../dist/node/infrastructure/xml/document.js";
import { readTrackData } from "../../dist/node/infrastructure/xml/trackdata.js";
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
  expect(decodeSamples(buffer, "altitude")[0]![0]).toEqual({
    ...segment,
    time: null,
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

it("agrees with server analysis for recorded and derived speeds, M4 and missing values", () => {
  const raw =
    Buffer.from(`<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><Placemark><gx:Track>
 <when>2026-01-01T00:00:00.123456Z</when><when>2026-01-01T00:00:01.123455Z</when><when>2026-01-01T00:00:04.123457Z</when>
 <gx:coord>179.999 10 0</gx:coord><gx:coord>180 10 4</gx:coord><gx:coord>-179.999 10 22</gx:coord>
 <ExtendedData><Data name="GxTrackExtendedData"><value>2.1,44;1,3;3.20,2;</value></Data></ExtendedData>
 </gx:Track><LineString><coordinates>0,0 0,1,1</coordinates></LineString></Placemark></Document></kml>`);
  const samples = decodeSamples(encodeTrackSamples(raw));
  for (const mode of ["auto", "derived"] as const) {
    const source = withDocument(raw, (d) =>
      readTrackData(d, "", { includeSpeeds: mode === "auto" }),
    );
    for (const viewport of [
      undefined,
      { axis: "distance" as const, pixels: 2 },
    ]) {
      expect(analyzeSamples(samples, mode, viewport)).toEqual(
        analyzeTrack(source, undefined, viewport),
      );
    }
  }
  const display = sampleGeometry(samples, {
    id: "track",
    entry: "test",
    kind: "Default",
    date: "",
    name: "",
    sha256: "a".repeat(64),
    segments: 1,
    points: 2,
    sampling: { points: 5, order: [1, 0], ignored: [0], tunnels: [[1, 0]] },
  });
  expect(display).toEqual({
    segments: [
      [
        [0, 0],
        [0, 1],
      ],
    ],
    tunnel_segments: [],
  });
});

it("keeps heights attached to reordered visible segments and leaves tunnels unmeasured", () => {
  const second = {
    ...segment,
    longitude: Float64Array.of(120, 121, 122),
    altitude: Float64Array.of(0, -25, NaN),
  };
  const tracks = decodeSamples(
    encodeSamples([[segment, second, segment]]),
    "altitude",
  );
  const result = sampleGeometry(
    tracks,
    {
      id: "test",
      entry: "test",
      kind: "Default",
      date: "",
      name: "",
      sha256: "a".repeat(64),
      points: 8,
      segments: 3,
      sampling: {
        points: 9,
        order: [1, 2, 0],
        ignored: [2],
        tunnels: [[1, 0]],
      },
    },
    true,
  );
  expect(result.altitudes).toEqual([second.altitude, segment.altitude]);
  expect(result.tunnel_segments).toEqual([2]);
  expect(result.altitudes?.[2]).toBeUndefined();
});

it("preserves decimal spellings and resets predictors at each segment in both formats", () => {
  const rows = ["0.0,2.0000001", "11.00,0.000", "999999.999999999,101.14000"];
  const pair = { ...segment, fields: [{ field: "GxTrackExtendedData", rows }] };
  const tracks = [
    [
      pair,
      { ...pair, altitude: Float64Array.of(0, 1.1234567, Number.MIN_VALUE) },
    ],
    [pair],
  ];
  for (const codec of [1, 2] as const) {
    const raw = encodeSamples(tracks, codec);
    expect(raw[2]).toBe(codec);
    expect(decodeSamples(raw)).toStrictEqual(tracks);
    const offset = raw.length - new DataView(raw.buffer).getUint32(27, true);
    if (codec === 2) {
      expect(raw[offset]).toBe(0);
      for (const bad of [offset + 1, offset + 2]) {
        const broken = raw.slice();
        broken[bad] = 10;
        expect(() => decodeSamples(broken)).toThrow();
      }
    }
  }
  const fallback = [
    [
      pair,
      {
        ...pair,
        fields: [
          {
            field: "GxTrackExtendedData",
            rows: ["1e+2,03", "-0,空", "-1.230,0.00"],
          },
        ],
      },
    ],
  ];
  expect(decodeSamples(encodeSamples(fallback))).toStrictEqual(fallback);
});
