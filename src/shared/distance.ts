import GeographicLib from "geographiclib-geodesic";
export function distance(a: [number, number], b: [number, number]): number {
  return GeographicLib.Geodesic.WGS84.Inverse(a[1], a[0], b[1], b[0]).s12!;
}
