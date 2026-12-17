import { expect, it } from "vitest";
import { kmlRoot } from "../../dist/node/domain/kml-edit.js";
import { withDocument } from "../../dist/node/infrastructure/xml/document.js";
import { readCheckedTrack } from "../../dist/node/infrastructure/xml/trackdata.js";

const data = (value: string) =>
  `<ExtendedData><Data name="GxTrackExtendedData"><value>${value}</value></Data></ExtendedData>`;
const track = (fields: string) =>
  `<gx:Track><gx:coord>1 2 3</gx:coord><gx:coord>3 4</gx:coord>${fields}</gx:Track>`;
const check = (content: string) =>
  withDocument(
    Buffer.from(kmlRoot(`<Placemark>${content}</Placemark>`)),
    (doc) => readCheckedTrack(doc),
  );
const time = "<when>2026-12-16T00:00:00.123456Z</when>";
const oneArray =
  '<ExtendedData><SchemaData><gx:SimpleArrayData name="speed"><gx:value>1</gx:value></gx:SimpleArrayData></SchemaData></ExtendedData>';
it.each([
  [time, "时间戳有 1 条"],
  [time + "<when/>", "第 2 个时间戳为空"],
  ["<gx:angles>0</gx:angles>", "方向记录有 1 条"],
  [oneArray, "逐点数组“speed”有 1 条"],
  [data(""), "扩展记录有 0 条"],
  [data("0,1;1,2;2,3;"), "扩展记录有 3 条"],
  [data("0,1;1,2;").repeat(2), "扩展记录重复"],
  [data("0,1;1;"), "第 2 条格式"],
  [data("0,1;1,NaN;"), "第 2 条格式"],
  [data("0,1;-1,2;"), "第 2 条格式"],
  [data("1e999,2;1,1;"), "第 1 条格式"],
])("rejects invalid samples %s", (fields, message) => {
  expect(() => check(track(fields))).toThrow(message);
});
it("checks segments independently and requires an unambiguous owner for Placemark arrays", () => {
  expect(() =>
    check(track(data("1,2;")) + track(data("1,2;3,4;5,6;"))),
  ).toThrow("第 1 段");
  expect(() => check(oneArray + track(""))).toThrow("逐点数组");
  expect(() => check(oneArray + track("").repeat(2))).toThrow("无法唯一分配");
});
it("keeps absent fields, missing heights and optional trailing separators local to their segment", () => {
  const { samples, data: parsed } = check(
    track(time.repeat(2) + data("0.10,2;1e1,-3")) +
      track("") +
      "<LineString><coordinates>5,6 7,8,9</coordinates></LineString>",
  );
  expect(samples.map((s) => s.columns.length)).toEqual([2, 0, 0]);
  expect(samples[0]!.columns[1]!.rows).toEqual(["0.10,2", "1e1,-3"]);
  expect(
    parsed.tracks[0]!.segments.map((s) => Array.from(s.altitude!)),
  ).toEqual([
    [3, NaN],
    [3, NaN],
    [NaN, 9],
  ]);
});

it("does not reject malformed vendor logs or statistics when point samples are aligned", () => {
  const fields =
    '<ExtendedData><Data name="PauseTimes"><value>20:pause;10:resume;unknown</value></Data></ExtendedData>';
  const summary =
    '<ExtendedData><Data name="TrackTypeId"><value>8</value></Data><Data name="Distance"><value>unknown</value></Data></ExtendedData>';
  const raw = Buffer.from(
    kmlRoot(
      `<Document>${summary}<Placemark>${track(time.repeat(2) + fields)}</Placemark></Document>`,
    ),
  );
  withDocument(raw, (doc) =>
    expect(readCheckedTrack(doc).samples[0]!.count).toBe(2),
  );
});
