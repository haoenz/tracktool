export { distance } from "../shared/distance.js";
export type EditOperation =
  | { kind: "set-tag"; tag: string; create: boolean }
  | { kind: "altitude-targets" }
  | { kind: "altitude-apply"; values: (number | null)[] };
export type EditResult = {
  outputs: { xml: string }[];
  count?: number;
  locations?: [number, number][];
};
export const xmlText = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
export const kmlOpening = `<?xml version="1.0" encoding="utf-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">`;
export const kmlRoot = (body: string) => kmlOpening + body + "</kml>";
