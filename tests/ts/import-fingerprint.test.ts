import { expect, it } from "vitest";
import { trackFingerprint } from "../../dist/node/infrastructure/xml/track-fingerprint.js";

const document = `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
<Document><name><![CDATA[18:20 散步]]></name>
<ExtendedData>
  <Data name="ContextInfo"><value>app:2bulu-V8.1.1</value></Data>
  <Data name="TrackTags"><value>散步</value></Data>
</ExtendedData>
<Placemark><gx:Track>
  <when>2026-04-17T10:20:16.000001Z</when><when>2026-04-17T10:21:16Z</when>
  <gx:coord>121.00001 31 10</gx:coord><gx:coord>121 31</gx:coord>
  <gx:angles>1 2 3</gx:angles><gx:angles>4 5 6</gx:angles>
  <ExtendedData>
    <Data name="GxTrackExtendedData"><value>0.1,3.5,sensor;1,2;</value></Data>
    <Data name="PauseTimes"><value>1000:pause;2000:resume;</value></Data>
    <SchemaData><gx:SimpleArrayData name="hr"><gx:value>70</gx:value><gx:value>71</gx:value></gx:SimpleArrayData></SchemaData>
  </ExtendedData>
</gx:Track></Placemark></Document></kml>`;
const key = (xml: string) => trackFingerprint(Buffer.from(xml));

it("compares parsed values across KML formatting, names and exporter versions", () => {
  const original = key(document);
  expect(original).toBeDefined();
  expect(
    key(
      document
        .replace("<![CDATA[18:20 散步]]>", "1820 散步")
        .replace("V8.1.1", "V9.3.0")
        .replace("10:21:16Z", "18:21:16+08:00")
        .replace("31 10", "31.00   10.0")
        .replace("0.1,3.5", "0.10,3.50")
        .replaceAll("\n", "\r\n"),
    ),
  ).toBe(original);
  expect(
    trackFingerprint(
      Buffer.from(document.replace("散步</value>", "徒步</value>")),
      "散步",
    ),
  ).toBe(original);
});

it.each([
  ["121.00001", "121.00001001"],
  [".000001Z", ".000002Z"],
  ["31 10", "31 11"],
  ["121 31</", "121 31 0</"],
  ["0.1,3.5", "0.2,3.5"],
  ["0.1,3.5", "0.1,3.6"],
  ["sensor", "other"],
  ["1000:pause", "1100:pause"],
  ["1 2 3", "1 2 4"],
  [">70<", ">72<"],
  ["散步</value>", "徒步</value>"],
])("preserves changes to %s in a deep comparison", (before, after) => {
  const changed = key(document.replace(before, after));
  expect(changed).toBeDefined();
  expect(changed).not.toEqual(key(document));
});

it("keeps segment boundaries and refuses to match invalid or empty inputs", () => {
  const lines = (rows: string[]) =>
    document.replace(
      /<gx:Track>[\s\S]*<\/gx:Track>/,
      rows
        .map(
          (row) => `<LineString><coordinates>${row}</coordinates></LineString>`,
        )
        .join(""),
    );
  const one = key(lines(["1,2 3,4 5,6 7,8"]));
  const two = key(lines(["1,2 3,4", "5,6 7,8"]));
  expect(one).toBeDefined();
  expect(two).toBeDefined();
  expect(one).not.toEqual(two);
  expect(key("<kml>")).toBeUndefined();
  expect(key(lines([]))).toBeUndefined();
  expect(key(document.replace(";1,2;", ";"))).toBeUndefined();
});
