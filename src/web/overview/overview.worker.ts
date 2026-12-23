import type { Tile, OverviewRequest, TileResult } from "./overview-messages.js";
import { LruStore } from "../../shared/lru.js";
import geojsonvt from "geojson-vt";
import {
  createTileLookup,
  projected,
  overviewFeatures,
  OVERVIEW_TILING,
  type DisplayFeature,
  type TileFragment,
} from "../../shared/overview-geometry.js";
import { overviewTile } from "../../shared/overview-tile.js";
import { pointLimit, type GeometryCatalog } from "../../shared/packed.js";
import type { OverviewEntry } from "../../shared/overview.js";
import { readGeometry } from "../cache/local-geometry.js";

let catalog: GeometryCatalog;
type Row = TileFragment & { entry: OverviewEntry };
let lookup: ReturnType<typeof createTileLookup<Row>>;
const recent = new LruStore<
  string,
  { features: DisplayFeature[]; points: number }
>(128, 50_000, (row) => row.points);
async function featuresFor(entry: OverviewEntry) {
  const cached = recent.get(entry.id);
  if (cached) return cached.features;
  const data = await readGeometry(catalog.archiveId, entry, false);
  if (!data) return;
  const features = overviewFeatures(
    entry.id,
    data.segments,
    catalog.crs,
    entry.kind,
    data.tunnel_segments,
  );
  recent.set(entry.id, { features, points: entry.points });
  return features;
}
let active: { key: string; index: ReturnType<typeof geojsonvt> } | undefined;

const pending = new Set<number>();
async function render({ id, x, y, z }: Tile) {
  const rows = lookup(z, x, y);
  // Wide views can cover the entire archive. Bound both decoding and index
  // lifetime; the server already has a cached low-zoom pyramid.
  if (rows.length > 512) return;
  let points = 0;
  for (const { entry } of rows) {
    points += Math.max(entry.points, entry.sampling?.points ?? 0);
    if (points > pointLimit) return;
  }
  const key = JSON.stringify(rows.map((f) => f.hash));
  if (active?.key !== key) {
    const features: DisplayFeature[] = [];
    // Limit concurrent IndexedDB reads while preserving feature order.
    for (let i = 0; i < rows.length; i += 8) {
      const group = await Promise.all(
        rows.slice(i, i + 8).map(({ entry }) => featuresFor(entry)),
      );
      if (!pending.has(id)) return;
      for (const batch of group) {
        if (!batch) return;
        for (const feature of batch) features.push(feature);
      }
    }
    // Keep the previous index when a read was cancelled or a sample was missing.
    active = undefined;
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
self.onmessage = ({ data }: MessageEvent<OverviewRequest>) => {
  if ("cancel" in data) {
    pending.delete(data.cancel);
    return;
  }
  if ("entries" in data) {
    catalog = data;
    const entries = new Map(data.entries.map((e) => [e.id, e]));
    if (
      data.entries.some((e) => !e.error && !Object.hasOwn(data.fragments, e.id))
    )
      throw new Error("概览缺少轨迹范围");
    recent.clear();
    active = undefined;
    lookup = createTileLookup(
      Object.entries(data.fragments).map(([id, f]) => ({
        hash: id,
        entry: entries.get(id)!,
        visible: projected(f.visible),
        tunnels: projected(f.tunnels),
      })),
    );
    return;
  }
  pending.add(data.id);
  chain = chain.then(async () => {
    if (!pending.has(data.id)) return;
    const bytes = await render(data).catch(() => undefined);
    if (!pending.delete(data.id)) return;
    self.postMessage({ id: data.id, bytes } satisfies TileResult, {
      transfer: bytes ? [bytes] : [],
    });
  });
};
