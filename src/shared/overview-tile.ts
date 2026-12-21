import type geojsonvt from "geojson-vt";
import vtpbf from "vt-pbf";
import { OVERVIEW_TILING } from "./overview-geometry.js";
export function overviewTile(
  index: ReturnType<typeof geojsonvt>,
  z: number,
  x: number,
  y: number,
) {
  const raw = index.getTile(z, x, y);
  const features = (raw?.features ?? []).filter((f) =>
    f.tags?.role === "point"
      ? z < Number(f.tags.minLineZoom)
      : z >= Number(f.tags?.minLineZoom),
  );
  return vtpbf.fromGeojsonVt(
    { tracks: { features } },
    { extent: OVERVIEW_TILING.extent, version: 2 },
  );
}
