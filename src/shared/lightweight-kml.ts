import { rdpSamples } from "./rdp.js";
import type { TRACK_KINDS } from "./track-style.js";

type Category = (typeof TRACK_KINDS)[number];
const styles: Record<Category, [string, string]> = {
  Default: ["普通行程", "ff2257ff"],
  Train: ["火车行程", "ff413830"],
  Flight: ["飞机行程", "1ab5ad00"],
};
export function collectionMarkup(category: Category) {
  const [name, color] = styles[category];
  const style = `<LineStyle><color>${color}</color><width>3</width></LineStyle>`;
  const placemark = `<Placemark><name>${name}</name><Style>${style}</Style>`;
  return {
    name,
    style,
    placemark,
    opening: `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>${placemark}<MultiGeometry>`,
    end: "</MultiGeometry></Placemark></Document></kml>",
  };
}

export function lightweightLine(
  longitude: Float64Array,
  latitude: Float64Array,
  tolerance = 0,
  altitude?: Float64Array | null,
) {
  const keep =
    tolerance > 0 ? rdpSamples(longitude, latitude, tolerance) : undefined;
  const points: string[] = [];
  const indices: number[] = [];
  for (let i = 0; i < longitude.length; i++) {
    if (keep && !keep[i]) continue;
    const height = altitude?.[i];
    const xy = `${longitude[i]},${latitude[i]}`;
    const point = Number.isFinite(height) ? `${xy},${height}` : xy;
    if (point !== points.at(-1)) {
      points.push(point);
      indices.push(i);
    }
  }
  // A stationary segment still needs two vertices to be a KML LineString.
  if (points.length === 1) points.push(points[0]!);
  return {
    xml: `<LineString><coordinates>${points.join(" ")}</coordinates></LineString>`,
    indices,
  };
}
