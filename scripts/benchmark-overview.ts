import assert from "node:assert/strict";
import {
  filterOverview,
  localBounds,
} from "../dist/node/shared/overview-query.js";
import {
  createTileLookup,
  projected,
} from "../dist/node/shared/overview-geometry.js";
import type { GeometryCatalog } from "../dist/node/shared/packed.js";
import type { OverviewEntry } from "../dist/node/shared/overview.js";

function fixture(count: number): GeometryCatalog {
  const entries: OverviewEntry[] = [];
  const fragments: GeometryCatalog["fragments"] = {};
  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(8, "0");
    const offset = (i * 7919) % count;
    const name = "轨迹-" + id;
    entries.push({
      id,
      name,
      entry: "Default/" + name + ".kml",
      kind: i % 3 ? "Default" : "Train",
      date: "2026-01-01",
      start_time_us: String(1767225600000000n + BigInt(offset)),
      points: 100,
      segments: 1,
      sha256: id.padStart(64, "0"),
    });
    const west = 100 + (offset % 1000) / 100,
      south = 30 + (i % 313) / 100;
    fragments[id] = {
      visible: { south, north: south + 0.02, intervals: [[west, west + 0.02]] },
    };
  }
  return {
    archiveId: "bench",
    version: "a".repeat(32),
    crs: "wgs84",
    entries,
    fragments,
  };
}

function measure(run: (iteration: number) => number) {
  const times: number[] = [];
  let checksum = 0;
  for (let i = 0; i <= 15; i++) {
    const start = performance.now();
    checksum += run(i);
    times.push(performance.now() - start);
  }
  const first = times.shift()!;
  times.sort((a, b) => a - b);
  return {
    firstMs: +first.toFixed(3),
    medianMs: +times[7]!.toFixed(3),
    checksum,
  };
}

for (const size of [1000, 10000, 50000]) {
  const catalog = fixture(size),
    { entries, fragments } = catalog;
  const query = { q: "", from: "", to: "", sort: "date-desc" };
  const ids = Array.from(
    { length: 100 },
    (_, i) => entries[(i * 997) % size]!.id,
  );
  const selected = new Set(ids);
  const lookup = createTileLookup(
    entries.map(({ id }) => ({
      hash: id,
      visible: projected(fragments[id]!.visible),
    })),
  );
  const search = measure((i) => {
    const rows = filterOverview(entries, {
      ...query,
      q: i % 2 ? "轨迹" : "default/",
    });
    assert.equal(rows.length, size);
    assert.equal(
      rows[0]!.start_time_us,
      String(1767225600000000n + BigInt(size - 1)),
    );
    return rows.length;
  });
  const candidates = measure(
    () => filterOverview(entries, query, selected).length,
  );
  const bounds = measure(() => localBounds(catalog, ids, true)!.count);
  assert.equal(candidates.checksum, 1600);
  assert.equal(bounds.checksum, 1600);
  const pan = measure((i) => {
    let hits = 0;
    for (let x = 790 + (i % 4); x < 798 + (i % 4); x++)
      for (let y = 414; y < 419; y++) hits += lookup(10, x, y).length;
    return hits;
  });
  assert.ok(pan.checksum > 0);
  console.log(
    JSON.stringify({
      size,
      search,
      candidates,
      bounds,
      pan,
      heapMiB: Math.round(process.memoryUsage().heapUsed / 2 ** 20),
    }),
  );
}
