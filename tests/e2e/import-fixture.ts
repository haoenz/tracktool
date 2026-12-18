import { readFileSync } from "node:fs";

// Independent uploads in the shared archive need distinct KML bytes.
export function namedKml(name: string) {
  const xml = readFileSync("tests/ts/fixtures/m4/2026-10-01 轨迹.kml", "utf8");
  return Buffer.from(xml.replace("中文轨迹", name));
}
