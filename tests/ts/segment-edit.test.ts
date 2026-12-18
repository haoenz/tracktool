import { XmlElement } from "libxml2-wasm";
import {
  GAP_DETECTION_THRESHOLDS,
  SegmentEditSchema,
} from "../../dist/node/shared/track-edit.js";
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import Database from "better-sqlite3";
import {
  xmlStats,
  withDocument,
  namespaces,
} from "../../dist/node/infrastructure/xml/document.js";
import { readManifest } from "../../dist/node/infrastructure/xml/manifest.js";
import { displayKml } from "../../dist/node/infrastructure/xml/display.js";
import { executeEdit } from "../../dist/node/infrastructure/xml/edit.js";
import {
  readCheckedTrack,
  readTrackData,
} from "../../dist/node/infrastructure/xml/trackdata.js";
import {
  composeGroups,
  editSegments,
} from "../../dist/node/infrastructure/xml/segment-edit.js";
import {
  bindSegments,
  evaluatePresentation,
  resolvedEdges,
  detectSegmentGaps,
  detectSegmentDrift,
} from "../../dist/node/domain/presentation.js";
import { kmlRoot } from "../../dist/node/domain/kml-edit.js";
import {
  VersionStore,
  currentEntry,
  archiveId,
} from "../../dist/node/infrastructure/archive/versions.js";
import {
  ArchiveWriter,
  addEntry,
} from "../../dist/node/infrastructure/archive/writer.js";
import { prepareSegmentEdit } from "../../dist/node/infrastructure/archive/segment-editor.js";
import {
  readTransaction,
  transaction,
} from "../../dist/node/infrastructure/archive/database.js";
import type { SegmentInput } from "../../dist/node/domain/segment-edit.js";
import type { Presentation } from "../../dist/node/domain/track-version.js";

const encode = (text: string) => new TextEncoder().encode(text);
const line = (coordinates: string, id = "g") =>
  `<LineString id="${id}"><tessellate>1</tessellate><coordinates>${coordinates}</coordinates></LineString>`;
const times = [
  "2026-01-01T00:00:00.000001+08:00",
  "2026-01-01T00:00:01.000002+08:00",
  "2026-01-01T00:00:02.000003+08:00",
  "2026-01-01T00:00:03.000004+08:00",
];
const coords = [
  "120.00000 30.0 0",
  "120.00001 30.0",
  "120.00002 30.0 12.000",
  "120.00003 30.0 15",
];
const recordsPath =
  "//gx:Track/kml:ExtendedData/kml:Data[@name='GxTrackExtendedData']/kml:value";
const track = `<gx:Track id="g"><altitudeMode>absolute</altitudeMode><gx:altitudeMode>relativeToSeaFloor</gx:altitudeMode>${times.map((t) => `<when>${t}</when>`).join("")}${coords.map((c, i) => `<gx:coord custom="p${i}">${c}</gx:coord>`).join("")}${coords.map((_, i) => `<gx:angles>${i} 0 0</gx:angles>`).join("")}<Model id="model"><Location><longitude>120</longitude><latitude>30</latitude></Location></Model><ExtendedData><Data name="GxTrackExtendedData"><value>0,1;1.230,2,a&amp;b;2,3;3,4;</value></Data><Data name="PauseTimes"><value>unrelated</value></Data><SchemaData schemaUrl="#schema"><gx:SimpleArrayData name="speed">${["1.000", "", "3.00", "4"].map((v) => `<gx:value>${v}</gx:value>`).join("")}</gx:SimpleArrayData></SchemaData><custom:note xmlns:custom="urn:custom">保留 &amp; 元数据</custom:note></ExtendedData><!-- track note --></gx:Track>`;
const mixed = encode(
  kmlRoot(
    `<Document><name>原行程</name><description><![CDATA[a < b & c]]></description><Style id="style"><LineStyle><color>ff0000ff</color></LineStyle></Style><Schema id="schema"><gx:SimpleArrayField name="speed" type="double"/></Schema><ExtendedData><Data name="TrackTags"><value>徒步</value></Data></ExtendedData><Folder><name>层级</name><Placemark id="p"><name>混合</name><styleUrl>#style</styleUrl><MultiGeometry>${line("119,30 120,30", "same")}<gx:MultiTrack><gx:interpolate>1</gx:interpolate>${track}</gx:MultiTrack></MultiGeometry></Placemark></Folder><Placemark><description>untouched</description>${line("120.1,30 120.2,30", "same")}</Placemark></Document>`,
  ),
);
function source(raw: Uint8Array = mixed, version = "v1"): SegmentInput {
  const manifest = readManifest(raw, (i) => `${version}-s${i}`);
  expect(manifest.status, manifest.error ?? "").toBe("ready");
  return {
    version_id: version,
    raw,
    segments: manifest.segments,
    settings: {
      schema: 1,

      order: manifest.segments.map((s) => s.segment_id),
      ignored: [],
      gaps: manifest.segments.slice(1).map((segment, i) => ({
        from: manifest.segments[i]!.segment_id,
        to: segment.segment_id,
        reason: "tunnel",
      })),
    },
  };
}
function view(input: SegmentInput) {
  return evaluatePresentation(
    withDocument(input.raw, (doc) =>
      bindSegments(readTrackData(doc), input.segments),
    ),
    input.settings,
  );
}
function next(result: ReturnType<typeof editSegments>): SegmentInput {
  return { ...result, version_id: "next" };
}
function values(raw: Uint8Array, xpath: string) {
  return withDocument(raw, (doc) =>
    doc.find(xpath, namespaces).map((n) => n.content),
  );
}
function unchanged(raw: Uint8Array) {
  return withDocument(raw, (doc) =>
    doc
      .get('//kml:Placemark[kml:description="untouched"]', namespaces)!
      .canonicalizeToString({ withComments: true }),
  );
}

it("keeps Placemark samples aligned on prune and refuses ambiguous ownership or lengths", () => {
  const make = (geometry: string, speeds: number[]) =>
    source(
      encode(
        kmlRoot(
          `<Placemark><ExtendedData><Data name="device"><value>recorder</value></Data><SchemaData><gx:SimpleArrayData name="speed">${speeds.map((n) => `<gx:value>${n}</gx:value>`).join("")}</gx:SimpleArrayData></SchemaData></ExtendedData>${geometry}</Placemark>`,
        ),
      ),
    );
  const geometry =
    "<gx:Track><gx:coord>1 0</gx:coord><gx:coord>2 0</gx:coord><gx:coord>3 0</gx:coord></gx:Track>";
  const prune = (input: SegmentInput) =>
    editSegments(
      input,
      {
        kind: "prune",
        segment_id: input.segments[0]!.segment_id,
        ranges: [{ start: 1, end: 2 }],
      },
      "prune",
    );
  const result = prune(make(geometry, [10, 20, 30]));
  expect(values(result.raw, "//gx:coord")).toEqual(["1 0", "3 0"]);
  expect(values(result.raw, "//gx:value")).toEqual(["10", "30"]);
  expect(values(result.raw, "//kml:Data/kml:value")).toEqual(["recorder"]);
  expect(() => prune(make(geometry, [10, 20]))).toThrow("长度");
  expect(() =>
    prune(
      make(
        `<MultiGeometry>${geometry}${geometry}</MultiGeometry>`,
        [10, 20, 30],
      ),
    ),
  ).toThrow("无法唯一分配");
});

it("partitions bound Placemark samples between journeys and rewrites both ends of each reference", () => {
  const schema = (id: string, samples: number[]) =>
    `<SchemaData id="${id}" schemaUrl="#fields"><gx:SimpleArrayData name="speed">${samples.map((n) => `<gx:value>${n}</gx:value>`).join("")}</gx:SimpleArrayData></SchemaData>`;
  const binding = (data: string, geometry: string) =>
    `<tt:sampleSource xmlns:tt="urn:tracktool:display:2" data="#${data}" geometry="#${geometry}"/>`;
  const make = (links: string, first = [11, 12]) =>
    source(
      encode(
        kmlRoot(
          `<Document><Schema id="fields"><gx:SimpleArrayField name="speed" type="double"/></Schema><Placemark><ExtendedData><Data name="device"><value>recorder</value></Data>${schema("s1", first)}${schema("s2", [21, 22])}${links}</ExtendedData><MultiGeometry>${["a", "b"].map((id) => `<gx:Track id="${id}"><gx:coord>1 0</gx:coord><gx:coord>2 0</gx:coord></gx:Track>`).join("")}</MultiGeometry></Placemark><Placemark>${line("3,0 4,0", "other")}</Placemark></Document>`,
        ),
      ),
    );
  const split = (
    input: SegmentInput,
    selected = input.settings.order.slice(0, 2),
  ) =>
    composeGroups(
      input,
      [],
      selected.map((segment_id) => ({
        seed: segment_id,
        segments: [{ version_id: input.version_id, segment_id }],
      })),
    );
  const links = binding("s1", "a") + binding("s2", "b");
  const outputs = split(make(links));
  for (const [i, { raw }] of outputs.entries()) {
    expect(values(raw, "//gx:value")).toEqual(
      i === 0 ? ["11", "12"] : ["21", "22"],
    );
    expect(values(raw, "//kml:Data/kml:value")).toEqual(["recorder"]);
    const link = "//*[local-name()='sampleSource']";
    for (const [reference, target] of [
      [link + "/@geometry", "//gx:Track"],
      [link + "/@data", "//kml:SchemaData"],
      ["//kml:SchemaData/@schemaUrl", "//kml:Schema"],
    ] as const) {
      const ids = values(raw, target + "/@id");
      expect(ids).toHaveLength(1);
      expect(values(raw, reference)).toEqual(["#" + ids[0]]);
    }
  }
  const ambiguous = make("");
  expect(() => split(ambiguous)).toThrow("无法唯一分配");
  expect(() => split(make(links, [11]))).toThrow("长度");
  expect(() => split(make(links + binding("missing", "a")))).toThrow(
    "引用缺失",
  );
  expect(
    values(
      split(ambiguous, [ambiguous.settings.order[2]!])[0]!.raw,
      "//gx:value",
    ),
  ).toEqual([]);
  const implicit = source(
    encode(
      kmlRoot(
        `<Placemark><ExtendedData>${schema("s", [1, 2]).replace(' schemaUrl="#fields"', "")}</ExtendedData><LineString><coordinates>1,0 2,0</coordinates></LineString></Placemark>`,
      ),
    ),
  );
  expect(values(split(implicit)[0]!.raw, "//gx:value")).toEqual(["1", "2"]);
});

it("parses a many-segment source once across journey outputs and preserves selected order", () => {
  const input = source(
    encode(
      kmlRoot(
        "<Document>" +
          Array.from(
            { length: 60 },
            (_, i) =>
              `<Placemark><name>${i}</name>${line(`${i},0 ${i},1`)}</Placemark>`,
          ).join("") +
          "</Document>",
      ),
    ),
  );
  const ids = input.settings.order.toReversed();
  const groups = [ids.slice(0, 30), ids.slice(30)].map((part, i) => ({
    seed: String(i),
    segments: part.map((segment_id) => ({
      version_id: input.version_id,
      segment_id,
    })),
  }));
  const before = xmlStats.parses;
  const results = composeGroups(input, [], groups);
  // One source parse and two bounded output parses per journey, independent of the number of segments.
  expect(xmlStats.parses - before).toBe(5);
  expect(results.flatMap((r) => r.segments.map((s) => s.segment_id))).toEqual(
    ids,
  );
  expect(
    results.flatMap((r) => values(r.raw, "//kml:Placemark/kml:name")),
  ).toEqual(Array.from({ length: 60 }, (_, i) => String(59 - i)));
});
it("internally splits a nested Track into one KML, preserves aligned attributes, and keeps other segment identities", () => {
  const input = source(),
    s = input.segments[1]!,
    before = Buffer.from(input.raw),
    other = unchanged(input.raw);
  input.segments[1]!.source_kind = "measured";
  const result = editSegments(
    input,
    {
      kind: "split_segment",
      segment_id: s.segment_id,
      after_point_indices: [2, 0],
    },
    "split",
  );
  expect(result.segments.map((s) => s.point_count)).toEqual([2, 1, 2, 1, 2]);
  expect(result.segments[0]!.segment_id).toBe(input.segments[0]!.segment_id);
  expect(result.segments.at(-1)!.segment_id).toBe(
    input.segments[2]!.segment_id,
  );
  expect(
    result.segments.slice(1, 4).every((s) => s.source_kind === "measured"),
  ).toBe(true);
  expect(values(result.raw, "//kml:when")).toEqual(times);
  expect(values(result.raw, "//gx:coord")).toEqual(coords);
  expect(values(result.raw, "//gx:coord/@custom")).toEqual([
    "p0",
    "p1",
    "p2",
    "p3",
  ]);
  expect(values(result.raw, "//gx:angles")).toEqual([
    "0 0 0",
    "1 0 0",
    "2 0 0",
    "3 0 0",
  ]);
  expect(values(result.raw, "//gx:value")).toEqual(["1.000", "", "3.00", "4"]);
  expect(values(result.raw, recordsPath)).toEqual([
    "0,1;",
    "1.230,2,a&b;2,3;",
    "3,4;",
  ]);
  expect(
    values(result.raw, "//kml:Data[@name='PauseTimes']/kml:value"),
  ).toEqual(["unrelated", "unrelated", "unrelated"]);
  expect(values(result.raw, "//gx:interpolate")).toEqual(["0"]);
  expect(unchanged(result.raw)).toBe(other);
  expect(Buffer.from(input.raw)).toEqual(before);
  expect(result.settings.gaps).toHaveLength(2);
  expect(result.settings.gaps.every((e) => e.reason === "tunnel")).toBe(true);
  expect(view(next(result)).edges).toHaveLength(2);
  expect(
    result.sources
      .filter((s) => s.source_segment_id === input.segments[1]!.segment_id)
      .map((s) => [s.start, s.end_exclusive]),
  ).toEqual([
    [0, 1],
    [1, 3],
    [3, 4],
  ]);
  expect(
    Buffer.from(
      editSegments(
        input,
        {
          kind: "split_segment",
          segment_id: s.segment_id,
          after_point_indices: [2, 0],
        },
        "split",
      ).raw,
    ),
  ).toEqual(Buffer.from(result.raw));
});
it("binds each split annotation to its adjacent children and preserves existing endpoint annotations", () => {
  const input = source();
  const [before, middle, after] = input.settings.order;
  const result = editSegments(
    input,
    {
      kind: "split_segment",
      segment_id: middle,
      after_point_indices: [2, 0, 1],
      gap_annotations: [
        { after_point_index: 2, reason: "other" },
        { after_point_index: 0, reason: "tunnel" },
      ],
    },
    "annotated-split",
  );
  const [, first, second, third, fourth] = result.settings.order;
  expect(result.settings.gaps).toEqual([
    { from: before, to: first, reason: "tunnel" },
    { from: fourth, to: after, reason: "tunnel" },
    { from: first, to: second, reason: "tunnel" },
    { from: third, to: fourth, reason: "other" },
  ]);
  expect(
    view(next(result)).connections.map(({ from, to }) => [from, to]),
  ).toContainEqual([first, second]);
  expect(view(next(result)).edges).toHaveLength(3);
});
it("splits a direct Placemark LineString, keeps precise tokens and wraps its geometry", () => {
  const input = source(
      encode(
        kmlRoot(
          `<Placemark><name>one</name>${line("120.000,30 120.1,30,0 120.2,30,3.450")}</Placemark>`,
        ),
      ),
    ),
    result = editSegments(
      input,
      {
        kind: "split_segment",
        segment_id: input.segments[0]!.segment_id,
        after_point_indices: [0],
      },
      "line",
    );
  expect(values(result.raw, "//kml:coordinates")).toEqual([
    "120.000,30",
    "120.1,30,0 120.2,30,3.450",
  ]);
  expect(
    values(result.raw, "//kml:Placemark/kml:MultiGeometry/kml:LineString"),
  ).toHaveLength(2);
  expect(view(next(result)).connections).toEqual([]);
});
it("prunes non-overlapping ranges preserving aligned series without inventing time or altitude", () => {
  const input = source(),
    id = input.segments[1]!.segment_id;
  const result = editSegments(
    input,
    {
      kind: "prune",
      segment_id: id,
      ranges: [
        { start: 2, end: 3 },
        { start: 0, end: 1 },
      ],
    },
    "prune",
  );
  expect(result.segments[1]!.segment_id).toBe(id);
  expect(values(result.raw, "//gx:coord")).toEqual([coords[1], coords[3]]);
  expect(values(result.raw, "//kml:when")).toEqual([times[1], times[3]]);
  expect(values(result.raw, "//gx:value")).toEqual(["", "4"]);
  expect(values(result.raw, recordsPath)).toEqual(["1.230,2,a&b;3,4;"]);
  expect(result.changes.removed_points).toBe(2);
  expect(
    result.sources
      .filter((s) => s.source_segment_id === id)
      .map((s) => [s.start, s.end_exclusive]),
  ).toEqual([
    [1, 2],
    [3, 4],
  ]);
});
it.each([
  {
    kind: "prune",
    ranges: [
      { start: 0, end: 3 },
      { start: 2, end: 4 },
    ],
  },
  { kind: "prune", ranges: [{ start: 0, end: 4 }] },
  { kind: "prune", ranges: [{ start: 3, end: 5 }] },
  { kind: "split_segment", after_point_indices: [3] },
  { kind: "split_segment", after_point_indices: [1, 1] },
  {
    kind: "split_segment",
    after_point_indices: [1],
    gap_annotations: [{ after_point_index: 2, reason: "tunnel" }],
  },
  {
    kind: "split_segment",
    after_point_indices: [1],
    gap_annotations: [
      { after_point_index: 1, reason: "tunnel" },
      { after_point_index: 1, reason: "other" },
    ],
  },
  {
    kind: "split_segment",
    after_point_indices: [1],
    gap_annotations: [{ after_point_index: 1, reason: "unknown" }],
  },
])("rejects invalid edit ranges: %j", (op) => {
  const input = source();
  expect(() =>
    editSegments(
      input,
      { ...op, segment_id: input.segments[1]!.segment_id },
      "invalid",
    ),
  ).toThrow();
});
it.each(["when", "angles", "array", "extension"])(
  "rejects ambiguous %s sample alignment without losing untouched nodes",
  (type) => {
    let text = Buffer.from(mixed).toString();
    if (type === "when") text = text.replace(`<when>${times[0]}</when>`, "");
    if (type === "angles")
      text = text.replace("<gx:angles>0 0 0</gx:angles>", "");
    if (type === "array") text = text.replace("<gx:value>1.000</gx:value>", "");
    if (type === "extension")
      text = text.replace(
        "</gx:Track>",
        '<custom:r xmlns:custom="urn:custom">0</custom:r><custom:r xmlns:custom="urn:custom">1</custom:r></gx:Track>',
      );
    const input = source(encode(text));
    expect(() =>
      editSegments(
        input,
        {
          kind: "prune",
          segment_id: input.segments[1]!.segment_id,
          ranges: [{ start: 0, end: 1 }],
        },
        "bad",
      ),
    ).toThrow(/alignment|array/);
  },
);
it("keeps missing timestamps as aligned empty slots and never passes them as measured time", () => {
  const input = source(
    encode(
      Buffer.from(mixed)
        .toString()
        .replace(`<when>${times[1]}</when>`, "<when/>"),
    ),
  );
  expect(input.segments[1]!.time_status).toBe("mismatch");
  const result = editSegments(
    input,
    {
      kind: "split_segment",
      segment_id: input.segments[1]!.segment_id,
      after_point_indices: [1],
    },
    "partial",
  );
  expect(values(result.raw, "//kml:when")).toEqual([
    times[0],
    "",
    times[2],
    times[3],
  ]);
  expect(view(next(result)).segments[1]!.time_us).toBeNull();
  expect(view(next(result)).segments[2]!.time_us).not.toBeNull();
  expect(() =>
    withDocument(
      encode(Buffer.from(input.raw).toString().replace(times[0]!, "bad")),
      (doc) => readTrackData(doc),
    ),
  ).toThrow("Invalid timestamp");
});
it("inserts a hand-drawn LineString with explicit snapping, removes bypass overrides, and preserves a single root feature", () => {
  const input = source(
    encode(
      kmlRoot(
        `<Placemark><MultiGeometry>${line("120,30,9 120.01,30,10", "a")}${line("120.02,30 120.03,30", "b")}</MultiGeometry></Placemark>`,
      ),
    ),
  );
  const [a, b] = input.settings.order as [string, string];
  input.settings.gaps = [{ from: a, to: b, reason: "other" as const }];
  const result = editSegments(
    input,
    {
      kind: "draw",
      after_segment_id: a,
      coordinates: [
        [0, 0],
        [120.015, 30],
        [0, 0, 100],
      ],
      snap_start: { segment_id: a, endpoint: "end" },
      snap_end: { segment_id: b, endpoint: "start" },
    },
    "draw",
  );
  const drawn = result.segments[2]!;
  expect(drawn).toMatchObject({
    source_kind: "hand_drawn",
    geometry_kind: "LineString",
    time_status: "absent",
  });
  expect(result.settings.order).toEqual([a, drawn.segment_id, b]);
  expect(result.changes.removed_gaps).toEqual([
    { from: a, to: b, reason: "other" as const },
  ]);
  expect(values(result.raw, "//kml:coordinates").at(-1)).toBe(
    "120.01,30,10 120.015,30 120.02,30",
  );
  expect(values(result.raw, "/kml:kml/kml:Document")).toHaveLength(1);
  expect(view(next(result)).edges).toEqual([]);
  expect(view(next(result)).connections).toEqual([]); // snapped endpoints need no zero-length lines
  expect(values(result.raw, "//kml:when")).toEqual([]);
});
it("inserts independent drawings in batch order at each original boundary", () => {
  const input = source(
    encode(
      kmlRoot(
        `<Placemark><MultiGeometry>${line("120,30 121,30,5", "a")}${line("122,30 123,30,9", "b")}${line("124,30 125,30", "c")}</MultiGeometry></Placemark>`,
      ),
    ),
  );
  const [a, b, c] = input.settings.order as [string, string, string];
  input.settings.gaps.push({ from: a, to: c, reason: "other" });
  const operation = {
    kind: "draw",
    after_segment_id: b,
    coordinates: [
      [0, 0],
      [124, 30],
    ],
    snap_start: { segment_id: b, endpoint: "end" },
    additional_lines: [
      {
        after_segment_id: a,
        coordinates: [
          [0, 0],
          [121.5, 30],
        ],
        snap_start: { segment_id: a, endpoint: "end" },
      },
      {
        after_segment_id: a,
        coordinates: [
          [0, 0],
          [0, 0],
        ],
        import_kml: kmlRoot(
          `<Placemark>${line("121.5,30,11 122,30,12")}</Placemark>`,
        ),
      },
    ],
  };
  const result = editSegments(input, operation, "batch");
  const [first, second, third] = result.segments
    .slice(3)
    .map((s) => s.segment_id);
  expect(result.settings.order).toEqual([a, second, third, b, first, c]);
  expect(result.changes.added_points).toBe(6);
  expect(result.changes.removed_gaps).toEqual(input.settings.gaps);
  expect(result.settings.gaps).toEqual([]);
  expect(
    result.sources
      .filter((s) => s.evidence_kind === "manual")
      .map((s) => s.ordinal),
  ).toEqual([3, 4]);
  expect(values(result.raw, "//kml:coordinates").slice(3)).toEqual([
    "123,30,9 124,30",
    "121,30,5 121.5,30",
    "121.5,30,11 122,30,12",
  ]);
  expect(values(result.raw, "/kml:kml/kml:Document")).toHaveLength(1);
  expect(() =>
    editSegments(
      input,
      {
        ...operation,
        additional_lines: [
          { ...operation.additional_lines[0], after_segment_id: "missing" },
        ],
      },
      "bad",
    ),
  ).toThrow("未知的插入片段");
  expect(() =>
    editSegments(
      input,
      {
        ...operation,
        additional_lines: [
          { ...operation.additional_lines[1], import_kml: "<kml/>" },
        ],
      },
      "bad",
    ),
  ).toThrow();
  expect(
    SegmentEditSchema.safeParse({ ...operation, additional_lines: [operation] })
      .success,
  ).toBe(false);
});
it("composes mixed source segments in explicit order with styles and schemas, without inferring untimed sources as hand drawn", () => {
  const input = source(),
    other = source(
      encode(
        kmlRoot(
          `<Document><Style id="style"><LineStyle><color>ff00ff00</color></LineStyle></Style><Placemark><styleUrl>#style</styleUrl>${line("121,30 122,31")}</Placemark></Document>`,
        ),
      ),
      "v2",
    );
  other.segments[0]!.source_kind = "hand_drawn";
  const result = editSegments(
    input,
    {
      kind: "compose",
      segments: [
        {
          version_id: "v2",
          segment_id: other.segments[0]!.segment_id,
        },
        { version_id: "v1", segment_id: input.segments[1]!.segment_id },
      ],
    },
    "compose",
    [other],
  );
  expect(result.segments.map((s) => [s.geometry_kind, s.source_kind])).toEqual([
    ["LineString", "hand_drawn"],
    ["gx:Track", "unknown"],
  ]);
  expect(values(result.raw, "//kml:coordinates")).toEqual(["121,30 122,31"]);
  expect(values(result.raw, "//kml:when")).toEqual(times);
  const ids = values(result.raw, "//*[@id]/@id");
  expect(new Set(ids).size).toBe(ids.length);
  for (const ref of [
    ...values(result.raw, "//kml:styleUrl"),
    ...values(result.raw, "//kml:SchemaData/@schemaUrl"),
  ])
    expect(ids).toContain(ref.slice(1));
  expect(values(result.raw, "/kml:kml/kml:Document/kml:Schema")).toHaveLength(
    1,
  );
  expect(view(next(result)).connections).toEqual([]);
  expect(result.changes.removed_points).toBe(4);
});
it("uses locators instead of duplicate XML geometry IDs, validates source manifests and keeps edits deterministic", () => {
  const input = source(),
    bad = structuredClone(input);
  bad.segments[0]!.locator = [99];
  expect(() =>
    editSegments(
      bad,
      {
        kind: "prune",
        segment_id: bad.segments[0]!.segment_id,
        ranges: [{ start: 0, end: 1 }],
      },
      "bad",
    ),
  ).toThrow("manifest");
  const result = editSegments(
    input,
    {
      kind: "prune",
      segment_id: input.segments[2]!.segment_id,
      ranges: [{ start: 0, end: 1 }],
    },
    "last",
  );
  expect(result.segments[0]!.point_count).toBe(2);
  expect(result.segments[2]!.point_count).toBe(1);
});
it("does not bridge an ignored middle segment, supports explicit cross-links and separates measured, drawn and connection distances", () => {
  const input = source(
    encode(
      kmlRoot(
        `<Document><Placemark><MultiGeometry>${line("120,30 120.001,30", "a")}${line("120.002,30 120.003,30", "b")}${line("120.004,30 120.005,30", "c")}</MultiGeometry></Placemark></Document>`,
      ),
    ),
  );
  const [a, b, c] = input.settings.order as [string, string, string];
  input.segments[0]!.source_kind = "measured";
  input.segments[1]!.source_kind = "hand_drawn";
  const defaultView = view(input);
  expect(defaultView.connections).toHaveLength(2);
  expect(defaultView.totals.measured_m).toBeGreaterThan(0);
  expect(defaultView.totals.hand_drawn_m).toBeGreaterThan(0);
  expect(defaultView.totals.unknown_m).toBeGreaterThan(0);
  expect(defaultView.totals.measured_speed_mps).toBeNull();
  input.settings.ignored = [b];
  expect(view(input).edges).toEqual([]);
  expect(view(input).segments.map((s) => s.segment_id)).toEqual([a, c]);
  input.settings.gaps = [{ from: a, to: c, reason: "tunnel" as const }];
  expect(view(input).connections).toHaveLength(1);
  expect(view(input).connections).toHaveLength(1);
  expect(() =>
    resolvedEdges(
      { ...input.settings, order: [c, b, a] },
      input.settings.order,
    ),
  ).toThrow("展示设置校验失败");
});
it("binds same-content geometry independently to presentation snapshots and excludes drawn segments from timed speed", () => {
  const input = source();
  input.segments[1]!.source_kind = "measured";
  const segments = withDocument(input.raw, (doc) =>
    bindSegments(readTrackData(doc), input.segments),
  );
  const other: Presentation = {
    ...input.settings,
    gaps: [],
    ignored: [input.settings.order[0]!],
  };
  const first = evaluatePresentation(segments, input.settings),
    second = evaluatePresentation(segments, other);
  expect(first.connections.length).toBeGreaterThan(second.connections.length);
  expect(second.totals.measured_speed_mps).toBeGreaterThan(0);
  expect(segments).toHaveLength(3);
  const drawn = segments.map((s) => ({
    ...s,
    source_kind: "hand_drawn" as const,
  }));
  expect(
    evaluatePresentation(drawn, input.settings).totals.measured_speed_mps,
  ).toBeNull();
  expect(input.settings.ignored).toEqual([]);
});
it("detects gaps and returning drift only within a fully timed segment and returns explicit edit indices", () => {
  const input = source(),
    s = withDocument(input.raw, (doc) =>
      bindSegments(readTrackData(doc), input.segments),
    )[1]!;
  const modified = {
    ...s,
    longitude: Float64Array.from([120, 121, 120.00001, 120.00002]),
  };
  expect(
    detectSegmentDrift(modified, {
      minPoints: 3,
      minStaySeconds: 1,
    }),
  ).toEqual([{ start: 1, end: 2 }]);
  expect(
    detectSegmentGaps(modified, { gapSeconds: 0.5, gapMeters: 1000 }),
  ).toMatchObject([
    { after_point_index: 0, time_ratio: null, distance_ratio: null },
    { after_point_index: 1, time_ratio: null, distance_ratio: null },
  ]);
  expect(() =>
    detectSegmentGaps({ ...s, time_us: null }, { gapSeconds: 1, gapMeters: 1 }),
  ).toThrow("完整的轨迹时间戳");
  expect(
    detectSegmentGaps(
      { ...s, time_us: BigInt64Array.from([...s.time_us!].reverse()) },
      { gapSeconds: 1, gapMeters: 1 },
    ),
  ).toEqual([]);
  const flat = { ...s, time_us: s.time_us!.map(() => 0n) };
  expect(detectSegmentDrift(flat)).toEqual([]);
});

it("counts repeated fixes toward a gap but splits only at the jump", () => {
  const segment = {
    kind: "gx:Track" as const,
    geometry_id: "frozen-fix",
    longitude: Float64Array.of(0, 0, 0, 0.018, 0.036),
    latitude: new Float64Array(5),
    time_us: BigInt64Array.of(
      0n,
      60_000_000n,
      150_000_000n,
      164_000_000n,
      166_000_000n,
    ),
    altitude: null,
  };
  for (const options of Object.values(GAP_DETECTION_THRESHOLDS)) {
    expect(detectSegmentGaps(segment, options)).toMatchObject([
      { after_point_index: 2, seconds: 164 },
    ]);
    const stop = {
      ...segment,
      longitude: Float64Array.of(0, 0, 0, 0.0001, 0.0002),
    };
    expect(detectSegmentGaps(stop, options)).toEqual([]);
    const moving = {
      ...segment,
      latitude: Float64Array.of(0, 0, 0.0001, 0.0001, 0.0001),
    };
    expect(detectSegmentGaps(moving, options)).toEqual([]);
    const reversed = {
      ...segment,
      time_us: BigInt64Array.of(
        0n,
        160_000_000n,
        150_000_000n,
        164_000_000n,
        166_000_000n,
      ),
    };
    expect(detectSegmentGaps(reversed, options)).toEqual([]);
  }
});

it("finds short recording gaps using both thresholds and compares them with nearby sampling", () => {
  const longitude = [179.995];
  const time = [0n];
  for (let i = 0; i < 22; i++) {
    const [seconds, degrees] =
      i === 4
        ? [174, 0.018]
        : i === 10
          ? [116, 0.0001]
          : i === 16
            ? [36, 0.003]
            : [2, 0.00025];
    longitude.push(((longitude[i]! + degrees + 180) % 360) - 180);
    time.push(time[i]! + BigInt(seconds * 1_000_000));
  }
  const segment = {
    kind: "gx:Track" as const,
    geometry_id: "gap-test",
    longitude: Float64Array.from(longitude),
    latitude: new Float64Array(longitude.length),
    time_us: BigInt64Array.from(time),
    altitude: null,
  };
  const standard = detectSegmentGaps(
    segment,
    GAP_DETECTION_THRESHOLDS.standard,
  );
  expect(standard).toMatchObject([
    { after_point_index: 4, seconds: 174, time_ratio: 87 },
  ]);
  expect(standard[0]!.meters).toBeCloseTo(2003.75, 1);
  expect(standard[0]!.distance_ratio).toBeCloseTo(72);

  const sensitive = detectSegmentGaps(
    segment,
    GAP_DETECTION_THRESHOLDS.sensitive,
  );
  expect(sensitive).toMatchObject([
    { after_point_index: 4, seconds: 174, time_ratio: 87 },
    { after_point_index: 16, seconds: 36, time_ratio: 18 },
  ]);
  expect(
    detectSegmentGaps(segment, { gapSeconds: 174.000001, gapMeters: 500 }),
  ).toEqual([]);
});

const dirs: string[] = [];
afterEach(() =>
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })),
);
function snapshot(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    return db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all()
      .map((row) => {
        const name = (row as { name: string }).name;
        return [
          name,
          db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
        ];
      });
  } finally {
    db.close();
  }
}
it("prepares without writes, publishes identities/settings/lineage atomically, replays, rejects stale input and preserves all originals", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tracktool-p2-"));
  dirs.push(dir);
  await new ArchiveWriter().init(dir);
  const file = path.join(dir, "archive.sqlite3");
  const ref = transaction(file, true, (db) =>
      currentEntry(
        db,
        addEntry(db, "2026-01-01 trip.kml", mixed, "Default").id,
      ),
    ),
    archive = readTransaction(file, archiveId),
    store = new VersionStore(file);
  const manifest = readTransaction(file, (db) =>
    db
      .prepare(
        "SELECT segment_id FROM track_segments WHERE version_id=? ORDER BY ordinal",
      )
      .all(ref.version_id),
  ) as { segment_id: string }[];
  const expected = {
    entry_id: ref.entry_id,
    version_id: ref.version_id,
    presentation_id: ref.presentation_id,
    generation: ref.generation,
    sha256: ref.sha256,
  };
  const request = {
    archive_id: archive,
    request_key: "split",
    target: expected,
    operation: {
      kind: "split_segment" as const,
      segment_id: manifest[1]!.segment_id,
      after_point_indices: [1],
    },
  };
  const before = snapshot(file),
    prepared = await prepareSegmentEdit(file, request);
  expect(snapshot(file)).toEqual(before);
  for (const text of ["1.230,2,a&b;0,1;", ""]) {
    const changed = structuredClone(prepared.publish);
    const first = changed.outputs[0]!;
    if (first.kind !== "version") throw new Error();
    first.raw = withDocument(first.raw, (doc) => {
      const value = doc.get(recordsPath, namespaces)!;
      if (!(value instanceof XmlElement)) throw new Error();
      if (text) {
        value.get("text()")!.remove();
        value.addText(text);
      } else value.get("..")!.remove();
      return encode(doc.toString());
    });
    expect(() => store.publish(changed)).toThrow("与来源不一致");
    expect(snapshot(file)).toEqual(before);
  }
  const output = store.publish(prepared.publish);
  expect(store.publish(prepared.publish)).toEqual(output);
  expect(output.entries[0]!.entry_id).toBe(ref.entry_id);
  expect(store.history(ref.entry_id)).toHaveLength(2);
  expect(Buffer.from(store.read(ref.version_id))).toEqual(Buffer.from(mixed));
  expect(
    readTransaction(file, (db) =>
      db
        .prepare(
          "SELECT segment_id FROM track_segments WHERE version_id=? ORDER BY ordinal",
        )
        .all(output.entries[0]!.version_id),
    ),
  ).toEqual(
    prepared.result.segments.map((s) => ({ segment_id: s.segment_id })),
  );
  await expect(
    prepareSegmentEdit(file, { ...request, request_key: "stale" }),
  ).rejects.toThrow("预览后轨迹已变化");
  const updated = output.entries[0]!;
  const target = {
    entry_id: updated.entry_id,
    version_id: updated.version_id,
    presentation_id: updated.presentation_id,
    generation: updated.generation,
    sha256: updated.sha256,
  };
  const settings = { ...prepared.result.settings };
  const presentation = await prepareSegmentEdit(file, {
    archive_id: archive,
    request_key: "settings",
    target,
    operation: { kind: "presentation", settings },
  });
  expect(Buffer.from(presentation.result.raw)).toEqual(
    Buffer.from(prepared.result.raw),
  );
  const shown = store.publish(presentation.publish).entries[0]!;
  expect(shown.version_id).toBe(updated.version_id);
  expect(shown.sha256).toBe(updated.sha256);
  expect(shown.presentation_id).not.toBe(updated.presentation_id);
  const count = store.history(ref.entry_id).length;
  expect(count).toBe(2);
  const bad = {
    ...prepared.publish,
    request_key: "bad-ids",
    inputs: [shown],
    outputs: prepared.publish.outputs.map((o) =>
      o.kind === "version" ? { ...o, segment_ids: ["duplicate"] } : o,
    ),
  };
  const state = snapshot(file);
  expect(() => store.publish(bad)).toThrow("片段标识");
  expect(snapshot(file)).toEqual(state);
});

it("remaps incoming/outgoing overrides and ignored segments when splitting, without bypassing a cut", () => {
  const input = source(),
    [a, b, c] = input.settings.order as [string, string, string];
  input.settings.ignored = [b];
  input.settings.gaps = [
    { from: a, to: b, reason: "other" as const },
    { from: b, to: c, reason: "tunnel" as const },
  ];
  const result = editSegments(
    input,
    { kind: "split_segment", segment_id: b, after_point_indices: [1] },
    "ignored-split",
  );
  const left = result.segments[1]!.segment_id,
    right = result.segments[2]!.segment_id;
  expect(result.settings.ignored).toEqual([left, right]);
  expect(result.settings.gaps).toEqual([
    { from: a, to: left, reason: "other" as const },
    { from: right, to: c, reason: "tunnel" as const },
  ]);
  expect(result.changes.before_edges).toEqual([]);
  expect(result.changes.after_edges).toEqual([]);
  expect(
    evaluatePresentation(view(next(result)).segments, {
      schema: 1,

      order: [a, c],
      ignored: [],
      gaps: [],
    }).connections,
  ).toEqual([]);
  const modelIds = values(result.raw, "//kml:Model/@id");
  expect(modelIds).toHaveLength(2);
  expect(new Set(modelIds).size).toBe(2);
});
it("supports prefixed KML/gx names and preserves unedited opaque metadata and local Model references", () => {
  const raw = encode(
    `<k:kml xmlns:k="${namespaces.kml}" xmlns:t="${namespaces.gx}" xmlns:x="urn:custom"><k:Document><k:ExtendedData><x:data>keep</x:data></k:ExtendedData><k:Placemark><t:Track id="track"><k:when>${times[0]}</k:when><k:when>${times[1]}</k:when><t:coord>120 30</t:coord><t:coord>121 31</t:coord><k:Model id="model"><k:Link><k:href>#model</k:href></k:Link></k:Model></t:Track></k:Placemark></k:Document></k:kml>`,
  );
  const input = source(raw),
    result = editSegments(
      input,
      {
        kind: "split_segment",
        segment_id: input.segments[0]!.segment_id,
        after_point_indices: [0],
      },
      "prefix",
    );
  expect(values(result.raw, "//gx:coord")).toEqual(["120 30", "121 31"]);
  expect(Buffer.from(result.raw).toString()).toContain("<x:data>keep</x:data>");
  const ids = values(result.raw, "//kml:Model/@id");
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  for (const href of values(result.raw, "//kml:href"))
    expect(ids).toContain(href.slice(1));
});
it("composes the same logical segment from two fixed versions with distinct output identities", () => {
  const input = source(
      encode(
        kmlRoot(
          `<Document><Placemark>${line("120,30 121,31")}</Placemark></Document>`,
        ),
      ),
    ),
    other = source(input.raw, "v2");
  other.segments[0]!.segment_id = input.segments[0]!.segment_id;
  other.settings.order = [input.segments[0]!.segment_id];
  const op = {
    kind: "compose",
    segments: [
      {
        version_id: input.version_id,
        segment_id: input.segments[0]!.segment_id,
      },
      {
        version_id: other.version_id,
        segment_id: other.segments[0]!.segment_id,
      },
    ],
  };
  const result = editSegments(input, op, "two-versions", [other]);
  expect(new Set(result.segments.map((s) => s.segment_id)).size).toBe(2);
  expect(result.sources.map((s) => s.source_version_id)).toEqual(["v1", "v2"]);
  expect(() =>
    editSegments(
      input,
      { ...op, segments: [op.segments[0], op.segments[0]] },
      "duplicate",
      [other],
    ),
  ).toThrow("Duplicate composition");
});
it("drops explicit bypasses around an insertion and requires deliberate fixes for backward overrides after reordering", () => {
  const input = source(),
    [a, , c] = input.settings.order as [string, string, string];
  input.settings.gaps = [{ from: a, to: c, reason: "tunnel" as const }];
  const drawn = editSegments(
    input,
    {
      kind: "draw",
      after_segment_id: a,
      coordinates: [
        [120, 30],
        [121, 31],
      ],
    },
    "bypass",
  );
  expect(drawn.changes.removed_gaps).toEqual(input.settings.gaps);
  expect(drawn.settings.gaps).toEqual([]);
  const order = [...input.settings.order].reverse();
  expect(() =>
    editSegments(
      input,
      { kind: "presentation", settings: { ...input.settings, order } },
      "reorder",
    ),
  ).toThrow("展示设置校验失败");
  const changed = editSegments(
    input,
    {
      kind: "presentation",
      settings: { ...input.settings, order, gaps: [] },
    },
    "reorder-fixed",
  );
  expect(Buffer.from(changed.raw)).toEqual(Buffer.from(input.raw));
  expect(changed.changes.removed_gaps).toEqual(input.settings.gaps);
});
it("omits zero-length dateline connections and never auto-connects independent evaluator calls", () => {
  const input = source(
    encode(
      kmlRoot(
        `<Document><Placemark><MultiGeometry>${line("179,30 180,30", "a")}${line("-180,30 -179,30", "b")}</MultiGeometry></Placemark></Document>`,
      ),
    ),
  );
  expect(view(input).edges).toHaveLength(1);
  expect(view(input).connections).toHaveLength(0);
  const segments = withDocument(input.raw, (doc) =>
    bindSegments(readTrackData(doc), input.segments),
  );
  for (const s of segments)
    expect(
      evaluatePresentation([s], {
        schema: 1,

        order: [s.segment_id],
        ignored: [],
        gaps: [],
      }).connections,
    ).toEqual([]);
});
it("prepares a composition from fixed historical/source-only versions and publishes source dependencies", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tracktool-p2-compose-"));
  dirs.push(dir);
  await new ArchiveWriter().init(dir);
  const file = path.join(dir, "archive.sqlite3"),
    store = new VersionStore(file);
  const target = transaction(file, true, (db) =>
      currentEntry(db, addEntry(db, "target.kml", mixed, "Default").id),
    ),
    archive = readTransaction(file, archiveId);
  const sourceRaw = encode(
    kmlRoot(
      `<Document><Placemark>${line("120,30 121,31")}</Placemark></Document>`,
    ),
  );
  const imported = store.publish({
    archive_id: archive,
    request_key: "source",
    kind: "import",
    algorithm_version: "test",
    params: {},
    inputs: [],
    outputs: [
      {
        kind: "version",
        path: "source.kml",
        category: null,
        raw: sourceRaw,
        state: "source_only",
        source_kinds: { 0: "hand_drawn" },
      },
    ],
  }).entries[0]!;
  const targetId = readTransaction(
      file,
      (db) =>
        (
          db
            .prepare(
              "SELECT segment_id FROM track_segments WHERE version_id=? AND ordinal=1",
            )
            .get(target.version_id) as { segment_id: string }
        ).segment_id,
    ),
    sourceId = readTransaction(
      file,
      (db) =>
        (
          db
            .prepare("SELECT segment_id FROM track_segments WHERE version_id=?")
            .get(imported.version_id) as { segment_id: string }
        ).segment_id,
    );
  const ref = {
    entry_id: target.entry_id,
    version_id: target.version_id,
    presentation_id: target.presentation_id,
    generation: target.generation,
    sha256: target.sha256,
  };
  const prepared = await prepareSegmentEdit(file, {
    archive_id: archive,
    request_key: "compose",
    target: ref,
    sources: [
      {
        entry_id: imported.entry_id,
        version_id: imported.version_id,
        presentation_id: imported.presentation_id,
        sha256: imported.sha256,
      },
    ],
    operation: {
      kind: "compose",
      segments: [
        { version_id: target.version_id, segment_id: targetId },
        { version_id: imported.version_id, segment_id: sourceId },
      ],
    },
  });
  expect(prepared.publish.historical_inputs).toEqual([
    { version_id: imported.version_id, sha256: imported.sha256 },
  ]);
  const result = store.publish(prepared.publish);
  expect(result.entries[0]!.entry_id).toBe(target.entry_id);
  expect(result.entries).toHaveLength(1);
  expect(
    readTransaction(file, (db) => currentEntry(db, imported.entry_id).state),
  ).toBe("source_only");
  expect(Buffer.from(store.read(imported.version_id))).toEqual(
    Buffer.from(sourceRaw),
  );
  expect(prepared.result.segments.map((s) => s.source_kind)).toEqual([
    "unknown",
    "hand_drawn",
  ]);
});

it("rejects unknown operations and composition flags", () => {
  expect(
    SegmentEditSchema.safeParse({ kind: "unknown", segment_id: "segment" })
      .success,
  ).toBe(false);
  for (const unknown of [true, false])
    expect(
      SegmentEditSchema.safeParse({
        kind: "compose",
        segments: [{ version_id: "version", segment_id: "segment", unknown }],
      }).success,
    ).toBe(false);
});

it("only connects tunnel annotations and preserves classification when visibility changes", () => {
  const input = source();
  const [a, b, c] = input.settings.order as [string, string, string];
  input.settings.gaps = [
    { from: a, to: b, reason: "other" },
    { from: b, to: c, reason: "tunnel" },
  ];
  const segments = withDocument(input.raw, (doc) =>
    bindSegments(readTrackData(doc), input.segments),
  );
  const before = structuredClone(input.settings);
  expect(evaluatePresentation(segments, input.settings).edges).toEqual([
    { from: b, to: c },
  ]);
  expect(evaluatePresentation(segments, input.settings, false).edges).toEqual(
    [],
  );
  expect(input.settings).toEqual(before);
  expect(
    evaluatePresentation(segments, { ...input.settings, gaps: [] }).edges,
  ).toEqual([]);
});
it("clears only gap annotations whose endpoint was pruned", () => {
  const input = source();
  const [a, b, c] = input.settings.order as [string, string, string];
  const result = editSegments(
    input,
    { kind: "prune", segment_id: b, ranges: [{ start: 0, end: 1 }] },
    "pruned-start",
  );
  expect(result.settings.gaps).toEqual([{ from: b, to: c, reason: "tunnel" }]);
  expect(result.changes.removed_gaps).toEqual([
    { from: a, to: b, reason: "tunnel" },
  ]);
  expect(result.changes.warnings).toContain(
    "中断端点已改变，相关原因标注已清除，请重新确认。",
  );
  const internal = editSegments(
    input,
    { kind: "prune", segment_id: b, ranges: [{ start: 1, end: 2 }] },
    "pruned-middle",
  );
  expect(internal.settings.gaps).toEqual(input.settings.gaps);
});

it("keeps measured rows independent of batched drawings through prune and restore", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tracktool-mixed-samples-"));
  dirs.push(dir);
  await new ArchiveWriter().init(dir);
  const file = path.join(dir, "archive.sqlite3"),
    store = new VersionStore(file);
  const raw = encode(
    kmlRoot(
      `<Document><Placemark>${track.replace("0,1;1.230,2,a&amp;b;2,3;3,4;", "0,1; 1.230,2;2,3;3,4")}</Placemark></Document>`,
    ),
  );
  const original = transaction(file, true, (db) =>
    currentEntry(db, addEntry(db, "2026-01-01 mixed.kml", raw, "Default").id),
  );
  const archive_id = readTransaction(file, archiveId);
  const segment_id = readTransaction(
    file,
    (db) =>
      (
        db
          .prepare("SELECT segment_id FROM track_segments WHERE version_id=?")
          .get(original.version_id) as { segment_id: string }
      ).segment_id,
  );
  const ref = ({
    entry_id,
    version_id,
    presentation_id,
    generation,
    sha256,
  }: typeof original) => ({
    entry_id,
    version_id,
    presentation_id,
    generation,
    sha256,
  });
  const draw = await prepareSegmentEdit(file, {
    archive_id,
    target: ref(original),
    request_key: "draw",
    operation: {
      kind: "draw",
      after_segment_id: segment_id,
      snap_start: { segment_id, endpoint: "end" },
      coordinates: [
        [0, 0],
        [121, 30],
        [122, 31],
      ],
      additional_lines: [
        {
          after_segment_id: segment_id,
          coordinates: [
            [122, 31],
            [123, 31, 7],
          ],
        },
      ],
    },
  });
  const output = draw.publish.outputs[0]!;
  if (output.kind !== "version") throw new Error("expected a version");
  expect(() =>
    store.publish({
      ...draw.publish,
      outputs: [
        { ...output, sources: output.sources!.filter((s) => s.ordinal !== 0) },
      ],
    }),
  ).toThrow("来源范围未覆盖");
  expect(
    readTransaction(file, (db) => currentEntry(db, original.entry_id)),
  ).toEqual(original);
  const drawn = store.publish(draw.publish).entries[0]!;
  expect(drawn.generation).toBe(original.generation + 1);
  const prune = await prepareSegmentEdit(file, {
    archive_id,
    target: ref(drawn),
    request_key: "prune",
    operation: {
      kind: "prune",
      segment_id,
      ranges: [
        { start: 0, end: 1 },
        { start: 2, end: 3 },
      ],
    },
  });
  const trimmed = store.publish(prune.publish).entries[0]!;
  const bytes = store.read(trimmed.version_id);
  expect(values(bytes, recordsPath)).toEqual(["1.230,2;3,4"]);
  expect(values(bytes, "//kml:when")).toEqual([times[1], times[3]]);
  expect(values(bytes, "//kml:LineString/kml:coordinates")).toEqual([
    "120.00003,30,15 121,30 122,31",
    "122,31 123,31,7",
  ]);
  expect(
    values(
      bytes,
      "//kml:LineString//kml:when | //kml:LineString//kml:ExtendedData",
    ),
  ).toEqual([]);
  const restored = store.restoreVersion(
    archive_id,
    ref(trimmed),
    drawn.version_id,
    drawn.presentation_id,
    "restore",
  ).entries[0]!;
  expect(store.read(restored.version_id)).toEqual(store.read(drawn.version_id));
  expect(Buffer.from(store.read(original.version_id))).toEqual(
    Buffer.from(raw),
  );
});

const sourceFields = {
  TrackId: "001234",
  OriginTrackId: "987",
  BeginTime: "1767196799000",
  EndTime: "1767196804000",
  TimeUsed: "5001",
  PauseTime: "2000",
  Distance: "123.4500",
  ElevationGain: "8.12",
  ElevationLoss: "5.30",
  SportAvgSpeed: "41.136288",
  PosStartName: "原起点",
  PosEndName: "原终点",
  StartDistrictId: "010",
  EndDistrictId: "020",
  ProductVersion: "and_9.3.0",
  ThumbnailId: "0009",
  VendorField: "001.00",
};
const pauseLog =
  "1767196800500:pause;1767196802500:resume;1767196802900:pause;";

function recording() {
  const fields = Object.entries(sourceFields)
    .map(
      ([name, value]) => `<Data name="${name}"><value>${value}</value></Data>`,
    )
    .join("");
  const points =
    times.map((t) => `<when>${t}</when>`).join("") +
    coords.map((c) => `<gx:coord>${c}</gx:coord>`).join("");
  return source(
    encode(
      kmlRoot(`<Document><ExtendedData>${fields}</ExtendedData>
    <Placemark><gx:Track>${points}<ExtendedData>
      <Data name="GxTrackExtendedData"><value>0,1;1,2;2,3;3,4;</value></Data>
      <Data name="PauseTimes"><value>${pauseLog}</value></Data>
      <Data name="VendorNote"><value>A &amp; B</value></Data>
    </ExtendedData></gx:Track></Placemark></Document>`),
    ),
  );
}

function expectSourceFields(raw: Uint8Array, copies = 1) {
  withDocument(raw, (doc) => {
    readCheckedTrack(doc);
    for (const [key, value] of Object.entries(sourceFields)) {
      expect(
        doc
          .find(`//kml:Data[@name='${key}']/kml:value`, namespaces)
          .map((n) => n.content),
        key,
      ).toEqual([value]);
    }
    for (const [key, value] of Object.entries({
      PauseTimes: pauseLog,
      VendorNote: "A & B",
    })) {
      expect(
        doc
          .find(
            `//gx:Track/kml:ExtendedData/kml:Data[@name='${key}']/kml:value`,
            namespaces,
          )
          .map((n) => n.content),
        key,
      ).toEqual(Array(copies).fill(value));
    }
  });
}
it.each([
  { start: 0, end: 1 },
  { start: 1, end: 3 },
  { start: 3, end: 4 },
])("preserves source metadata when removing points $start to $end", (range) => {
  const input = recording();
  const { raw } = editSegments(
    input,
    { kind: "prune", segment_id: input.settings.order[0], ranges: [range] },
    "remove",
  );
  expectSourceFields(raw);
  expect(values(raw, "//gx:coord")).toEqual(
    coords.filter((_, i) => i < range.start || i >= range.end),
  );
});
it("keeps the complete source log on each split segment and the original ID in each journey", () => {
  const input = recording();
  const split = next(
    editSegments(
      input,
      {
        kind: "split_segment",
        segment_id: input.settings.order[0],
        after_point_indices: [1],
      },
      "split",
    ),
  );
  expectSourceFields(split.raw, 2);
  const journeys = composeGroups(
    split,
    [],
    split.settings.order.map((segment_id, i) => ({
      seed: String(i),
      segments: [{ version_id: split.version_id, segment_id }],
    })),
  );
  expect(journeys).toHaveLength(2);
  for (const journey of journeys) expectSourceFields(journey.raw);
  split.settings.ignored = [split.settings.order[0]!];
  expectSourceFields(displayKml(split));
});
it("retains device statistics and endpoint labels through drawing, altitude fill and simplification", () => {
  const input = recording();
  const drawn = editSegments(
    input,
    {
      kind: "draw",
      after_segment_id: input.settings.order[0],
      coordinates: [
        [120, 30],
        [121, 31],
      ],
    },
    "draw",
  );
  expectSourceFields(drawn.raw);
  expect(values(drawn.raw, "//kml:LineString//kml:Data")).toEqual([]);
  const filled = executeEdit(input.raw, {
    kind: "altitude-apply",
    values: [8, 9],
  });
  expectSourceFields(encode(filled.outputs[0]!.xml));
  const simplified = displayKml(input, true, 100);
  expect(values(simplified, "//gx:coord")).toHaveLength(2);
  expectSourceFields(simplified);
});
