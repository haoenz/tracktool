import geojsonvt from "geojson-vt";
import {
  intersectTile,
  projected,
  overviewFeatures,
  OVERVIEW_TILING,
  type DisplayFeature,
  type TileFragment,
} from "../shared/overview-geometry.js";
import { overviewTile } from "../shared/overview-tile.js";
import { pointLimit, type GeometryCatalog } from "../shared/packed.js";
import type { OverviewEntry } from "../shared/overview.js";
import { readGeometry } from "./local-geometry.js";

type Tile = { id: number; z: number; x: number; y: number };
let catalog: GeometryCatalog;
let fragments: (TileFragment & { entry: OverviewEntry })[];
let active: { key: string; index: ReturnType<typeof geojsonvt> } | undefined;

async function render({ x, y, z }: Tile) {
  const rows = z === 0 ? fragments : intersectTile(fragments, z, x, y);
  // Wide views can cover the entire archive. Bound both decoding and index
  // lifetime; the server already has a cached low-zoom pyramid.
  if (
    rows.reduce((n, row) => n + row.entry.points, 0) > pointLimit ||
    rows.length > 512
  )
    return;
  const key = JSON.stringify(rows.map((f) => f.hash));
  if (active?.key !== key) {
    active = undefined;
    const features: DisplayFeature[] = [];
    for (const { entry } of rows) {
      const data = await readGeometry(catalog.archiveId, entry, false);
      if (!data) return;
      for (const feature of overviewFeatures(
        entry.id,
        data.segments,
        catalog.crs,
        entry.kind,
        data.tunnel_segments,
      ))
        features.push(feature);
    }
    active = {
      key,
      index: geojsonvt(
        { type: "FeatureCollection", features },
        OVERVIEW_TILING,
      ),
    };
  }
  const bytes = overviewTile(active.index, z, x, y);
  if (active.index.tileCoords.length >= 1024) active = undefined;
  if (bytes.byteLength <= 4 * 1024 ** 2) return bytes.slice().buffer;
}
let chain = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<GeometryCatalog | Tile>) => {
  if ("entries" in data) {
    catalog = data;
    const entries = new Map(data.entries.map((e) => [e.id, e]));
    fragments = Object.entries(data.fragments).map(([id, f]) => ({
      hash: id,
      entry: entries.get(id)!,
      visible: projected(f.visible),
      tunnels: projected(f.tunnels),
    }));
    return;
  }
  chain = chain.then(async () => {
    const bytes = await render(data).catch(() => undefined);
    self.postMessage(
      { id: data.id, bytes },
      { transfer: bytes ? [bytes] : [] },
    );
  });
};
