import { decodeSamples } from "../../dist/node/shared/sample-codec.js";
import { sampleGeometry } from "../../dist/node/shared/sample-geometry.js";
import {
  packGeometry,
  unpackGeometry,
  splitBatch,
  type GeometryCatalog,
} from "../../dist/node/shared/packed.js";
import { detailGeometry } from "../../dist/node/shared/overview-geometry.js";
import Database from "better-sqlite3";
import geojsonvt from "geojson-vt";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import * as geometry from "../../dist/node/domain/kml-edit.js";
import {
  createTileLookup,
  intersectTile,
  projected,
  OverviewExtent,
  OVERVIEW_TILING,
  overviewFeatures,
  splitOverviewLine,
  type DisplayFeature,
} from "../../dist/node/domain/overview.js";
import { SCHEMA } from "../../dist/node/infrastructure/archive/schema.js";
import {
  insertOperation,
  insertPresentation,
  insertVersion,
  publishEntry,
} from "../../dist/node/infrastructure/archive/versions.js";
import { FileConfigStore } from "../../dist/node/infrastructure/config-store.js";
import {
  buildOverview,
  encodedTile,
} from "../../dist/node/infrastructure/overview/build.js";
import {
  encodeObject,
  fingerprint,
  fragmentPath,
  generation,
  objectPath,
  overviewTileKey,
  readManifest,
  readObject,
  readStamp,
  tileFragments,
} from "../../dist/node/infrastructure/overview/files.js";
import { OverviewCache } from "../../dist/node/infrastructure/overview/cache.js";
import { OverviewService } from "../../dist/node/infrastructure/overview/service.js";
import { LIMITS } from "../../dist/node/infrastructure/overview/types.js";
import { readManifest as segmentManifest } from "../../dist/node/infrastructure/xml/manifest.js";
import { createApp } from "../../dist/node/server/app.js";
import type {
  OverviewCrs,
  OverviewStatus,
} from "../../dist/node/shared/overview.js";
import {
  compareOverviewEntries,
  type OverviewEntry,
} from "../../dist/node/shared/overview.js";
import * as sorting from "../../dist/node/shared/overview.js";

const require = createRequire(import.meta.url);
const decoderRequire = createRequire(require.resolve("vt-pbf"));
const Pbf = decoderRequire("pbf") as new (bytes: Uint8Array) => unknown;
const { VectorTile } = decoderRequire("@mapbox/vector-tile") as {
  VectorTile: new (pbf: unknown) => {
    layers: Record<
      string,
      {
        length: number;
        feature(i: number): {
          properties: Record<string, string | number>;
          loadGeometry(): { x: number; y: number }[][];
        };
      }
    >;
  };
};
const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});
const kml = (lines: string[], name = "test") =>
  `<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${name}</name><Placemark>${lines.map((line) => `<LineString><coordinates>${line}</coordinates></LineString>`).join("")}</Placemark></Document></kml>`;
function insert(
  db: Database.Database,
  id: string,
  xml: string,
  {
    date = "2026-10-14",
    tunnel = false,
  }: {
    date?: string | null;
    tunnel?: boolean;
  } = {},
) {
  const raw = Buffer.from(xml),
    sha = createHash("sha256").update(raw).digest("hex");
  const entry = {
    entry_id: id,
    version_id: id + ":v",
    presentation_id: id + ":p",
    path: `Default/${id}.kml`,
    category: "Default" as const,
    filename_date: date,
    sha256: sha,
    state: "active" as const,
    generation: 1,
  };
  const manifest = segmentManifest(raw, (n) => id + ":" + n),
    created = new Date().toISOString(),
    op = id + ":op";
  db.transaction(() => {
    insertOperation(db, {
      id: op,
      kind: "import",
      params: {},
      algorithm_version: "fixture",
      created_at: created,
      request_key: id,
      request_sha256: sha,
      result: { operation_id: op, entries: [entry] },
    });
    insertVersion(db, entry, op, created, raw, manifest, "imported", 1);
    insertPresentation(db, entry, op, created, {
      schema: 1,

      order: manifest.segments.map((s) => s.segment_id),
      ignored: [],
      gaps: tunnel
        ? [
            {
              from: manifest.segments[0]!.segment_id,
              to: manifest.segments[1]!.segment_id,
              reason: "tunnel",
            },
          ]
        : [],
    });
    publishEntry(db, entry, null, op);
  })();
}
async function fixture(
  options: { empty?: boolean; date?: string | null } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tracktool-overview-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "archive.sqlite3"),
    cache = path.join(dir, "cache");
  const db = new Database(source);
  db.exec(SCHEMA);
  db.pragma("foreign_keys=ON");
  db.pragma("journal_mode=WAL");
  db.prepare(
    "INSERT INTO archive_meta(singleton,archive_id) VALUES (1,'fixture')",
  ).run();
  if (!options.empty) {
    insert(db, "normal", kml(["116,39 116.1,39.1 116.2,39.05"]), {
      date: options.date,
    });
    insert(db, "tiny", kml(["116,39 116.0000001,39.0000001"]));
    insert(db, "seam", kml(["179.8,20 -179.7,21"]));
    insert(db, "single", kml(["116.03,39.03"]));
    insert(db, "broken", "<kml>");
  }
  db.close();
  return { dir, source, cache };
}
function service(
  source: string,
  cache: string,
  options: ConstructorParameters<typeof OverviewService>[2] = {},
) {
  const s = new OverviewService(source, cache, { pollMs: 30, ...options });
  cleanup.push(() => s.close());
  return s;
}
async function until<T>(get: () => Promise<T>, done: (value: T) => boolean) {
  for (let i = 0; i < 400; i++) {
    const value = await get();
    if (done(value)) return value;
    await delay(20);
  }
  throw Error("overview timeout");
}
async function ready(
  s: OverviewService,
  crs: OverviewCrs = "wgs84",
  previous?: string | null,
) {
  return until(
    () => s.status(crs),
    (v) => {
      if (v.state === "error") throw Error(v.error);
      return !!v.version && !v.updating && v.version !== previous;
    },
  );
}
function decoded(bytes: Uint8Array) {
  const layer = new VectorTile(new Pbf(gunzipSync(bytes))).layers.tracks!;
  if (!layer) return [];
  return Array.from({ length: layer.length }, (_, i) => layer.feature(i));
}
it("reads current display geometry before publication and agrees with the immutable overview", async () => {
  const { source, cache } = await fixture();
  const s = service(source, cache, { pollMs: 60000 });
  const original = await ready(s);
  const db = new Database(source);
  insert(db, "bridge", kml(["0,20", "150,20"]), { tunnel: true });
  db.close();
  const stamp = readStamp(source);
  expect(stamp.revision).toBeGreaterThan(original.revision!);
  const ids = ["bridge", "normal", "single", "seam"];
  const results = await Promise.all(ids.map((id) => s.currentDetail(id)));
  expect(results[0]!.geometry?.features.at(-1)?.properties).toMatchObject({
    gapReason: "tunnel",
  });
  await expect(s.currentDetail("missing")).rejects.toThrow(/找不到轨迹/);
  await expect(s.currentDetail("broken")).rejects.toThrow();
  const next = await ready(s, "wgs84", original.version);
  const identity = { archiveId: stamp.archiveId, revision: stamp.revision };
  expect(next).toMatchObject(identity);
  for (const current of results) {
    expect(current).toMatchObject(identity);
    const { entry, geometry, crs } = current;
    expect(await s.detail(next.version!, entry.id)).toEqual({
      version: next.version,
      entry,
      geometry,
      crs,
    });
  }
  expect(readStamp(source)).toEqual(stamp);
});

it("preserves segments, small-track identity, world wrapping and display-coordinate conversion", () => {
  const raw: [[number, number], [number, number]] = [
    [179.8, 20],
    [-179.7, 21],
  ];
  const parts = splitOverviewLine(raw);
  expect(parts).toHaveLength(2);
  expect(
    splitOverviewLine([
      [180, 0],
      [0, 0],
    ]),
  ).toEqual([
    [
      [180, 0],
      [0, 0],
    ],
  ]);
  expect(
    parts.every((line) =>
      line.every((p, i) => i === 0 || Math.abs(p[0] - line[i - 1]![0]) < 1),
    ),
  ).toBe(true);
  const features = overviewFeatures(
    "id",
    [
      raw,
      [[116, 39]],
      [
        [116, 39],
        [116.0000001, 39],
      ],
    ],
    "wgs84",
    "Flight",
  );
  expect(features.every((f) => f.properties.kind === "Flight")).toBe(true);
  expect(new Set(features.map((f) => f.properties.segmentId))).toEqual(
    new Set(["id:0", "id:1", "id:2"]),
  );
  expect(
    features
      .filter((f) => f.properties.segmentId === "id:2")
      .map((f) => f.properties.role),
  ).toEqual(["line", "point"]);
  const bounds = new OverviewExtent();
  bounds.add(overviewFeatures("seam", [raw], "wgs84"));
  expect(bounds.bounds()![2] - bounds.bounds()![0]).toBeCloseTo(0.5);
  expect(() => overviewFeatures("invalid", [[[120, 89]]], "wgs84")).toThrow(
    "纬度",
  );
  expect(() => overviewFeatures("empty", [], "wgs84")).toThrow("几何");
  expect(
    overviewFeatures("gcj", [[[116, 39]]], "gcj02")[0]!.geometry.coordinates,
  ).not.toEqual([116, 39]);
});
it("builds a complete decodable overview, reports bad entries, and never writes source indexes", async () => {
  const { source, cache } = await fixture(),
    before = await readFile(source),
    s = service(source, cache);
  const status = await ready(s);
  expect(status.summary).toEqual({
    entries: 5,
    valid: 4,
    invalid: 1,
    points: 8,
  });
  const manifest = await s.manifest(status.version!);
  expect(manifest.entries.find((e) => e.id === "broken")?.error).toBeTruthy();
  expect(
    manifest.entries.find((e) => e.id === "normal")?.distance_m,
  ).toBeGreaterThan(0);
  expect(manifest.entries.find((e) => e.id === "normal")?.date).toBe(
    "2026-10-14",
  );
  expect(manifest.entries.find((e) => e.id === "single")?.distance_m).toBe(0);
  const tile = decoded(await s.tile(status.version!, 0, 0, 0));
  expect(
    tile.every(
      (f) =>
        f.properties.kind ===
        manifest.entries.find((e) => e.id === f.properties.trackId)?.kind,
    ),
  ).toBe(true);
  expect(new Set(tile.map((f) => f.properties.trackId))).toEqual(
    new Set(["normal", "tiny", "seam", "single"]),
  );
  expect(
    tile.some(
      (f) => f.properties.trackId === "tiny" && f.properties.role === "point",
    ),
  ).toBe(true);
  const selection = await s.selectionBounds(
    status.version!,
    ["seam", "broken"],
    true,
  );
  expect(selection.ids).toEqual(["seam"]);
  expect(selection.bounds![2] - selection.bounds![0]).toBeCloseTo(0.5);
  await expect(
    s.selectionBounds(status.version!, ["broken"], true),
  ).resolves.toEqual({ bounds: null, ids: [] });
  const detail = (await s.detail(status.version!, "seam")) as {
    geometry: { features: { geometry: { coordinates: number[][][] } }[] };
  };
  expect(detail.geometry.features[0]!.geometry.coordinates).toHaveLength(2);
  const single = (await s.detail(status.version!, "single")) as {
    geometry: {
      features: { geometry: { type: string; coordinates: number[][] } }[];
    };
  };
  expect(single.geometry.features[0]!.geometry).toEqual({
    type: "MultiPoint",
    coordinates: [[expect.closeTo(116.03, 8), expect.closeTo(39.03, 8)]],
  });
  expect(await readFile(source)).toEqual(before);
  const db = new Database(source, { readonly: true });
  expect(db.prepare("SELECT count(*) AS n FROM kml_index").get()).toEqual({
    n: 0,
  });
  db.close();
});
it("excludes tunnel connections from print bounds for all journeys when switched off", async () => {
  const { source, cache } = await fixture({ empty: true });
  const db = new Database(source);
  insert(db, "tunnel-a", kml(["0,20", "150,20"]), { tunnel: true });
  insert(db, "tunnel-b", kml(["150,20", "-100,20"]), { tunnel: true });
  db.close();
  const s = service(source, cache);
  const { version } = await ready(s);
  const ids = ["tunnel-a", "tunnel-b"];
  const shown = await s.selectionBounds(version!, undefined, true);
  const hidden = await s.selectionBounds(version!, undefined, false);
  expect(shown.bounds).toEqual([
    0,
    expect.closeTo(20),
    260,
    expect.closeTo(20),
  ]);
  expect(hidden.bounds).toEqual([150, 20, 360, 20]);
  await expect(s.selectionBounds(version!, ids, false)).resolves.toEqual({
    bounds: hidden.bounds,
    ids,
  });
});
it("pins a read snapshot across concurrent archive writes", async () => {
  const { source, cache } = await fixture(),
    stamp = readStamp(source);
  let wrote = false;
  const manifest = await buildOverview(
    {
      source,
      root: cache,
      stamp,
      crs: "wgs84",
      fingerprint: fingerprint(stamp, "wgs84"),
      budget: LIMITS.buildBytes,
    },
    () => {
      if (wrote) return;
      wrote = true;
      const db = new Database(source);
      insert(db, "later", kml(["120,30 121,31"]));
      db.close();
    },
  );
  expect(manifest.revision).toBe(stamp.revision);
  expect(manifest.entries.some((e) => e.id === "later")).toBe(false);
  expect(readStamp(source).revision).toBe(stamp.revision + 1);
});
it("detects CLI-style writes, retains old snapshot tiles and entries, and separates CRS versions", async () => {
  const { source, cache } = await fixture(),
    s = service(source, cache),
    a = await ready(s);
  const old = await s.tile(a.version!, 0, 0, 0);
  const db = new Database(source);
  insert(db, "later", kml(["120,30 121,31"]));
  db.close();
  const updating = await s.status("wgs84");
  expect(updating.version).toBe(a.version);
  expect(updating.updating).toBe(true);
  expect(await s.tile(a.version!, 0, 0, 0)).toEqual(old);
  const b = await ready(s, "wgs84", a.version);
  expect(b.summary?.entries).toBe(6);
  expect(
    (await s.manifest(a.version!)).entries.some((e) => e.id === "later"),
  ).toBe(false);
  expect(
    decoded(await s.tile(b.version!, 0, 0, 0)).some(
      (f) => f.properties.trackId === "later",
    ),
  ).toBe(true);
  const gcj = await ready(s, "gcj02");
  expect(gcj.version).not.toBe(b.version);
  expect(gcj.revision).toBe(b.revision);
  expect((await s.manifest(gcj.version!)).crs).toBe("gcj02");
  expect((await s.manifest(gcj.version!)).entries).toEqual(
    (await s.manifest(b.version!)).entries,
  );
  let active = b;
  for (const id of ["third", "fourth"]) {
    const next = new Database(source);
    insert(next, id, kml(["120,30 121,31"]));
    next.close();
    const previous = active;
    active = await ready(s, "wgs84", previous.version);
    expect((await s.manifest(previous.version!)).revision).toBe(
      previous.revision,
    );
  }
  expect(s.cache.current.has("gcj02")).toBe(false);
  expect((await ready(s, "gcj02")).revision).toBe(active.revision);
});
it("restarts from a published manifest and ignores interrupted staging work", async () => {
  const { source, cache } = await fixture(),
    s = service(source, cache),
    a = await ready(s);
  await s.close();
  await mkdir(path.join(cache, "staging-orphan"));
  await writeFile(
    path.join(cache, "staging-orphan", "geometry.ndjson"),
    "partial",
  );
  const next = service(source, cache),
    b = await ready(next);
  expect(b.version).toBe(a.version);
  expect((await readdir(cache)).some((n) => n.startsWith("staging-"))).toBe(
    false,
  );
  expect(decoded(await next.tile(b.version!, 0, 0, 0)).length).toBeGreaterThan(
    0,
  );
});
it("reuses unchanged geometry and tiled bytes across revisions while refreshing the affected region", async () => {
  const { source, cache } = await fixture();
  const s = service(source, cache);
  const first = await ready(s);
  const before = await s.manifest(first.version!);
  const unaffected = [5, 31, 14] as const;
  const affected = [5, 26, 12] as const;
  const original = await s.tile(before.version, ...unaffected);
  const key = (m: typeof before) =>
    overviewTileKey(tileFragments(m, ...unaffected), ...unaffected);
  const tile = path.join(cache, "tiles", key(before) + ".pbf.gz");
  const tileInode = (await stat(tile, { bigint: true })).ino;
  const stored = fragmentPath(cache, before.fragments.normal!.hash);
  const geometryInode = (await stat(stored, { bigint: true })).ino;
  expect(decoded(original).some((f) => f.properties.trackId === "seam")).toBe(
    true,
  );

  const db = new Database(source);
  insert(db, "new", kml(["116,39 116.1,39.1"]));
  db.close();
  const next = await ready(s, "wgs84", before.version);
  const after = await s.manifest(next.version!);
  expect(after.fragments.normal).toEqual(before.fragments.normal);
  expect((await stat(stored, { bigint: true })).ino).toBe(geometryInode);
  expect(key(after)).toBe(key(before));
  expect(await s.tile(after.version, ...unaffected)).toEqual(original);
  expect((await stat(tile, { bigint: true })).ino).toBe(tileInode);
  expect(
    decoded(await s.tile(after.version, ...affected)).some(
      (f) => f.properties.trackId === "new",
    ),
  ).toBe(true);
  expect(
    decoded(await s.tile(before.version, ...affected)).some(
      (f) => f.properties.trackId === "new",
    ),
  ).toBe(false);
});
it("spatially filtered tiles match the whole-library index, including both dateline edges", async () => {
  const { source, cache } = await fixture();
  const s = service(source, cache);
  for (const crs of ["wgs84", "gcj02"] as const) {
    const status = await ready(s, crs);
    const m = await s.manifest(status.version!);
    const features = (
      await Promise.all(
        Object.values(m.fragments).map(
          async ({ hash }) =>
            JSON.parse(
              await readFile(fragmentPath(cache, hash), "utf8"),
            ) as DisplayFeature[],
        ),
      )
    ).flat();
    const full = geojsonvt(
      { type: "FeatureCollection", features },
      OVERVIEW_TILING,
    );
    const tiles = [
      [0, 0, 0],
      [2, 0, 1],
      [5, 0, 14],
      [5, 31, 14],
      [5, 26, 12],
      [8, 210, 97],
      [8, 211, 97],
      [8, 64, 95],
    ] as const;
    for (const [z, x, y] of tiles)
      expect(await s.tile(m.version, z, x, y)).toEqual(
        encodedTile(full, z, x, y),
      );
  }
});
it("restores a 50,000-entry manifest over 16 MiB and normalizes old filename dates on read", async () => {
  const { source, cache } = await fixture();
  const initial = service(source, cache);
  const { version } = await ready(initial);
  const manifest = await initial.manifest(version!);
  await initial.close();
  const base = manifest.entries.find((e) => e.id === "normal")!;
  const entries = Array.from({ length: LIMITS.entries }, (_, i) => ({
    ...base,
    id: String(i),
    entry: `Default/2026-10-14 行程${i}.kml`,
    name: `2026-10-14 行程${i}.kml`,
    date: i === 0 ? "2026-13-01" : base.date,
  }));
  const text = JSON.stringify({
    ...manifest,
    entries,
    summary: {
      entries: entries.length,
      valid: entries.length,
      invalid: 0,
      points: entries.length * base.points,
    },
  });
  expect(Buffer.byteLength(text)).toBeGreaterThan(16 * 1024 ** 2);
  const file = path.join(generation(cache, version!), "manifest.json");
  await writeFile(file, text);
  const next = service(source, cache);
  const restored = await next.manifest(version!);
  expect(restored.entries).toHaveLength(LIMITS.entries);
  expect(restored.entries[0]?.date).toBe("");
  await next.close();
  await truncate(file, LIMITS.buildBytes + 1);
  await expect(readManifest(cache, version!)).rejects.toThrow("读取上限");
});
it("rejects obsolete projected geometry on restart while retaining the WGS84 overview", async () => {
  const { source, cache } = await fixture();
  const old = service(source, cache);
  const wgs = await ready(old);
  const gcj = await ready(old, "gcj02");
  await old.close();
  const file = path.join(generation(cache, gcj.version!), "manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  await writeFile(
    file,
    JSON.stringify({ ...manifest, fingerprint: "0".repeat(64) }),
  );
  const next = service(source, cache);
  await expect(next.manifest(gcj.version!)).rejects.toThrow("已过期");
  expect((await ready(next, "gcj02")).version).not.toBe(gcj.version);
  expect((await ready(next)).version).toBe(wgs.version);
});
it("rebuilds older tile formats to include categories without modifying the source library", async () => {
  const { source, cache } = await fixture();
  const before = await readFile(source);
  const old = service(source, cache);
  const a = await ready(old);
  await old.close();
  const file = path.join(generation(cache, a.version!), "manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...manifest, format: 1 }));
  const next = service(source, cache);
  const b = await ready(next);
  expect(b.version).not.toBe(a.version);
  expect(
    decoded(await next.tile(b.version!, 0, 0, 0)).every(
      (f) => typeof f.properties.kind === "string",
    ),
  ).toBe(true);
  expect(await readFile(source)).toEqual(before);
});
it("keeps a published generation after a failed update and can explicitly retry", async () => {
  const { source, cache } = await fixture(),
    options = { pollMs: 30, buildBytes: LIMITS.buildBytes };
  const s = new OverviewService(source, cache, options);
  cleanup.push(() => s.close());
  const a = await ready(s);
  options.buildBytes = 1;
  const db = new Database(source);
  insert(db, "later", kml(["120,30 121,31"]));
  db.close();
  const failed = await until(
    () => s.status("wgs84"),
    (v) => v.state === "error",
  );
  expect(failed.version).toBe(a.version);
  expect(decoded(await s.tile(a.version!, 0, 0, 0)).length).toBeGreaterThan(0);
  options.buildBytes = LIMITS.buildBytes;
  await s.retry("wgs84");
  const b = await ready(s, "wgs84", a.version);
  expect(b.summary?.entries).toBe(6);
});
it("detects corrupt persisted geometry and repairs it without editing the archive", async () => {
  const { source, cache } = await fixture(),
    s = service(source, cache),
    a = await ready(s);
  await s.close();
  await writeFile(
    fragmentPath(cache, (await s.manifest(a.version!)).fragments.normal!.hash),
    "[]\n",
  );
  const next = service(source, cache);
  await ready(next);
  await expect(next.tile(a.version!, 5, 26, 12)).rejects.toThrow("损坏");
  expect((await next.status("wgs84")).error).toContain("损坏");
  await next.retry("wgs84");
  const b = await ready(next, "wgs84", a.version);
  expect(decoded(await next.tile(b.version!, 0, 0, 0)).length).toBeGreaterThan(
    0,
  );
});
it("regenerates corrupt encoded tiles and rejects versions from a replaced library", async () => {
  const { source, cache } = await fixture(),
    s = service(source, cache),
    a = await ready(s);
  const expected = await s.tile(a.version!, 0, 0, 0);
  const key = overviewTileKey(
    tileFragments(await s.manifest(a.version!), 0, 0, 0),
    0,
    0,
    0,
  );
  await s.close();
  await writeFile(path.join(cache, "tiles", key + ".pbf.gz"), "bad tile");
  const next = service(source, cache);
  expect(await next.tile(a.version!, 0, 0, 0)).toEqual(expected);
  await next.close();
  const db = new Database(source);
  db.exec("UPDATE archive_meta SET archive_id='replacement'");
  db.close();
  const replaced = service(source, cache);
  await expect(replaced.tile(a.version!, 0, 0, 0)).rejects.toThrow("过期");
  expect((await ready(replaced)).version).not.toBe(a.version);
});
it("reclaims retired generations under disk pressure and retains at most two revisions", async () => {
  const { source, cache } = await fixture(),
    s = service(source, cache);
  const a = await ready(s);
  const add = (id: string) => {
    const db = new Database(source);
    insert(db, id, kml(["120,30 121,31"]));
    db.close();
  };
  add("second");
  const b = await ready(s, "wgs84", a.version);
  const retiredBytes = (
    await stat(path.join(generation(cache, a.version!), "manifest.json"))
  ).size;
  async function size(dir: string): Promise<number> {
    let bytes = 0;
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      bytes += e.isDirectory() ? await size(f) : (await stat(f)).size;
    }
    return bytes;
  }
  const before = await size(cache);
  await s.cache.exclusive(() =>
    s.cache.room(s.cache.diskBytes - before + retiredBytes),
  );
  await expect(s.manifest(a.version!)).rejects.toThrow("过期");
  expect((await s.manifest(b.version!)).version).toBe(b.version);
  add("third");
  const c = await ready(s, "wgs84", b.version);
  add("fourth");
  await ready(s, "wgs84", c.version);
  expect(
    new Set([...s.cache.manifests.values()].map((m) => m.revision)).size,
  ).toBeLessThanOrEqual(2);
  await expect(s.manifest(b.version!)).rejects.toThrow("过期");
});
it("rejects concurrent cache ownership, releases locks on cancellation, and recovers stale locks", async () => {
  const { source, cache } = await fixture(),
    a = service(source, cache);
  await ready(a);
  const b = service(source, cache);
  expect((await b.status("wgs84")).error).toContain("另一个服务");
  await b.close();
  await a.retry("wgs84");
  await a.close();
  expect(
    (await readdir(cache)).some(
      (n) => n.startsWith("staging-") || n === "owner.json",
    ),
  ).toBe(false);
  await writeFile(
    path.join(cache, "owner.json"),
    JSON.stringify({ pid: 2147483647, owner: "dead" }),
  );
  const c = service(source, cache);
  expect((await ready(c)).version).toBeTruthy();
});
it("deduplicated tile requests survive one viewer aborting and recycle tiny index budgets", async () => {
  const { source, cache } = await fixture(),
    s = service(source, cache, { indexTiles: 1 }),
    a = await ready(s);
  const abort = new AbortController();
  const first = s.tile(a.version!, 10, 842, 390, abort.signal);
  const second = s.tile(a.version!, 10, 842, 390);
  abort.abort();
  await expect(first).rejects.toMatchObject({ code: "CANCELLED" });
  const bytes = await second;
  expect(decoded(bytes)).toBeDefined();
  expect(await s.tile(a.version!, 10, 842, 390)).toEqual(bytes);
});
it("handles an empty archive and refuses insufficient disk reservation", async () => {
  const { source, cache } = await fixture({ empty: true });
  const s = service(source, cache),
    status = await ready(s);
  expect(status.bounds).toBeNull();
  expect(status.summary?.entries).toBe(0);
  expect(decoded(await s.tile(status.version!, 0, 0, 0))).toEqual([]);
  const limited = service(source, path.join(cache, "limited"), {
    diskBytes: 1024,
  });
  expect(
    (
      await until(
        () => limited.status("wgs84"),
        (v) => v.state === "error",
      )
    ).error,
  ).toContain("空间");
});
it("preserves doubles, seams, repeated points and tunnel indices in packed geometry", () => {
  const source: Parameters<typeof packGeometry>[0] = {
    segments: [
      [
        [179.999999998, 0],
        [-179.977771, 0.000000019],
        [-179.977771, 0.000000019],
      ],
      [[-0, Number.MIN_VALUE]],
      [
        [116.39123456789123, 39.9],
        [-0.000000001, -85.05112878],
      ],
    ],
    tunnel_segments: [2],
  };
  const packed = packGeometry(source);
  const entry = { points: 6, segments: 3 };
  const decoded = unpackGeometry(packed, entry);
  expect(decoded).toStrictEqual(source);
  expect(detailGeometry("track", decoded)).toEqual(
    detailGeometry("track", source),
  );
  for (const broken of [
    packed.slice(0, -1),
    Uint8Array.from([...packed, 0]),
    new Uint8Array([1, ...Array(20).fill(255)]),
  ]) {
    expect(() => unpackGeometry(broken, entry)).toThrow();
  }
  expect(() => unpackGeometry(packed, { ...entry, points: 7 })).toThrow();
  expect(() => splitBatch(new ArrayBuffer(1), 1)).toThrow();
  expect(() => splitBatch(Uint8Array.of(3, 0, 0, 0, 1).buffer, 1)).toThrow();
  expect(() => splitBatch(Uint8Array.of(1, 0, 0, 0, 1, 2).buffer, 1)).toThrow();
});

it("authenticates overview routes and binds data to backend configuration", async () => {
  const { source, dir } = await fixture({ date: "2026-13-01" }),
    config = path.join(dir, "config.json");
  await writeFile(config, JSON.stringify({ archive_path: source }));
  const app = await createApp({
    configStore: new FileConfigStore({ path: config }),
    token: "overview-test",
    maps: { cache: path.join(dir, "http-cache") },
  });
  cleanup.push(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const headers = { "X-Tracktool-Token": "overview-test" };
  expect((await fetch(base + "/api/overview")).status).toBe(403);
  expect(
    (
      await fetch(base + "/api/overview", {
        headers: { ...headers, Origin: "https://wrong.invalid" },
      })
    ).status,
  ).toBe(403);
  expect(
    (await fetch(base + "/api/overview?path=/tmp/other.sqlite3", { headers }))
      .status,
  ).toBe(400);
  const status = await until(
    async () =>
      (await (
        await fetch(base + "/api/overview", { headers })
      ).json()) as OverviewStatus,
    (s) => s.state === "ready" && !s.updating,
  );
  const catalogUrl = base + "/api/overview/catalog?version=" + status.version;
  expect((await fetch(catalogUrl)).status).toBe(403);
  const full = await fetch(catalogUrl, { headers });
  const catalog = (await full.json()) as GeometryCatalog;
  expect(catalog.snapshot).toBe(status.snapshot);
  expect(
    (
      await fetch(catalogUrl, {
        headers: { ...headers, "If-None-Match": full.headers.get("etag")! },
      })
    ).status,
  ).toBe(304);
  expect(catalog.version).toBe(status.version);
  expect(catalog.entries).toHaveLength(5);
  const packed = (ids: string[], version = status.version) =>
    fetch(base + "/api/overview/packed", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ version, ids }),
    });
  const ids = ["tiny", "normal"];
  const samples = (
    ids: string[],
    index = false,
    version = status.version,
    codec?: number,
  ) =>
    fetch(base + "/api/overview/samples", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ version, ids, index, codec }),
    });
  const descriptors = (await (await samples(ids, true)).json()) as {
    hash: string;
    bytes: number;
  }[];
  const fromSamples = splitBatch(
    await (await samples(ids)).arrayBuffer(),
    ids.length,
  );
  for (const [i, member] of fromSamples.entries()) {
    expect(descriptors[i]).toEqual({
      hash: createHash("sha256").update(Buffer.from(member)).digest("hex"),
      bytes: member.byteLength,
    });
  }
  const v2 = (await (
    await samples(ids, true, status.version, 2)
  ).json()) as unknown[];
  const binary = await samples(ids, false, status.version, 2);
  expect(binary.headers.get("content-encoding")).toBeNull();
  for (const [i, member] of splitBatch(
    await binary.arrayBuffer(),
    ids.length,
  ).entries()) {
    const raw = gunzipSync(Buffer.from(member));
    expect(raw[2]).toBe(2);
    expect(decodeSamples(raw)).toEqual(
      decodeSamples(gunzipSync(Buffer.from(fromSamples[i]!))),
    );
    expect(v2[i]).toEqual({
      hash: createHash("sha256").update(raw).digest("hex"),
      checksum: createHash("sha256").update(Buffer.from(member)).digest("hex"),
      bytes: member.byteLength,
    });
  }
  expect((await samples(ids, true, status.version, 3)).status).toBe(400);
  for (const invalid of [[], ["absent"], ["tiny", "tiny"]])
    expect((await samples(invalid)).status).toBe(400);
  expect((await samples(ids, true, "0".repeat(32))).status).toBe(400);
  const response = await packed(ids);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-encoding")).toBeNull();
  const members = splitBatch(await response.arrayBuffer(), ids.length);
  for (const [i, id] of ids.entries()) {
    const entry = catalog.entries.find((row) => row.id === id)!;
    const coordinates = unpackGeometry(
      gunzipSync(new Uint8Array(members[i]!)),
      entry,
    );
    expect(
      sampleGeometry(
        decodeSamples(
          gunzipSync(new Uint8Array(fromSamples[i]!)),
          "coordinates",
        ),
        entry,
      ),
    ).toEqual(coordinates);
    const remote = await (
      await fetch(
        base + `/api/overview/entries/${id}/geometry?version=${status.version}`,
        { headers },
      )
    ).json();
    expect(remote).toEqual({
      crs: "wgs84",
      version: status.version,
      entry,
      geometry: detailGeometry(id, coordinates),
    });
  }
  for (const invalid of [
    [],
    ["absent"],
    ["tiny", "tiny"],
    Array.from({ length: 65 }, (_, i) => String(i)),
  ])
    expect((await packed(invalid)).status).toBe(400);
  expect((await packed(ids, "0".repeat(32))).status).toBe(400);
  const tileUrl =
    base +
    status.tiles!.replace("{z}", "0").replace("{x}", "0").replace("{y}", "0");
  expect((await fetch(tileUrl)).status).toBe(403);
  const tile = await fetch(tileUrl, {
    headers: { ...headers, "Accept-Encoding": "br, gzip" },
  });
  expect(tile.headers.get("content-encoding")).toBe("gzip");
  expect(tile.status).toBe(200);
  expect(tile.headers.get("cache-control")).toBe(
    "private, max-age=31536000, immutable",
  );
  expect(tile.headers.get("vary")).toContain("X-Tracktool-Token");
  const etag = tile.headers.get("etag")!;
  const unchanged = await fetch(tileUrl, {
    headers: { ...headers, "If-None-Match": etag },
  });
  expect(unchanged.status).toBe(304);
  expect(await unchanged.text()).toBe("");
  const denied = await fetch(tileUrl, {
    headers: { "X-Tracktool-Token": "expired", "If-None-Match": etag },
  });
  expect(denied.status).toBe(403);
  expect(denied.headers.get("cache-control")).toBe("no-store");
  const expired = await fetch(
    tileUrl.replace(status.version!, "0".repeat(32)),
    { headers: { ...headers, "If-None-Match": etag } },
  );
  expect(expired.status).toBe(400);
  expect(expired.headers.get("cache-control")).toBe("no-store");
  expect(
    (await fetch(base + "/api/overview", { headers })).headers.get(
      "cache-control",
    ),
  ).toBe("no-store");
  expect(tile.headers.get("content-type")).toContain("vector-tile");
  const raw = new VectorTile(new Pbf(new Uint8Array(await tile.arrayBuffer())));
  expect(raw.layers.tracks!.length).toBeGreaterThan(0);
  expect(
    (
      await fetch(base + `/api/overview/tiles/${status.version}/19/0/0.pbf`, {
        headers,
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await fetch(base + `/api/overview/tiles/${status.version}/0/1/0.pbf`, {
        headers,
      })
    ).status,
  ).toBe(400);
  const sortKeys = vi.spyOn(sorting, "overviewSortKey");
  const list = (await (
    await fetch(
      base + `/api/overview/entries?version=${status.version}&limit=2`,
      { headers },
    )
  ).json()) as { total: number; entries: unknown[] };
  expect(list.total).toBe(5);
  expect(list.entries).toHaveLength(2);
  expect(sortKeys).toHaveBeenCalledTimes(5);
  const lastPage = await fetch(
    base + `/api/overview/entries?version=${status.version}&offset=4&limit=1`,
    { headers },
  );
  expect(await lastPage.json()).toMatchObject({
    total: 5,
    entries: [{ id: "normal", date: "" }],
  });
  expect(sortKeys).toHaveBeenCalledTimes(5);
  const byName = await fetch(
    base + `/api/overview/entries?version=${status.version}&sort=name`,
    { headers },
  );
  expect(await byName.json()).toMatchObject({
    total: 5,
    entries: expect.arrayContaining([
      expect.objectContaining({ id: "normal", date: "" }),
    ]),
  });
  const dateFiltered = await fetch(
    base +
      `/api/overview/entries?version=${status.version}&from=2026-10-15&sort=name`,
    { headers },
  );
  expect(dateFiltered.status).toBe(200);
  expect(((await dateFiltered.json()) as { total: number }).total).toBe(0);
  const dated = await fetch(
    base +
      `/api/overview/entries?version=${status.version}&from=2026-10-14&to=2026-10-14&sort=date-asc`,
    { headers },
  );
  expect(((await dated.json()) as { total: number }).total).toBe(4);
  const filtered = (await (
    await fetch(
      base +
        `/api/overview/entries?version=${status.version}&ids=normal,tiny&kind=Default&q=tiny`,
      { headers },
    )
  ).json()) as { total: number; entries: { id: string }[] };
  expect(filtered.total).toBe(1);
  expect(filtered.entries[0]?.id).toBe("tiny");
  expect(
    (
      await fetch(
        base +
          `/api/overview/entries?version=${status.version}&ids=${Array(101).fill("normal").join(",")}`,
        { headers },
      )
    ).status,
  ).toBe(400);

  expect(
    (
      await fetch(
        base +
          `/api/overview/entries/normal/geometry?version=${status.version}`,
        { headers },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await fetch(base + `/api/overview/entries?version=${"0".repeat(32)}`, {
        headers,
      })
    ).status,
  ).toBe(400);
  const changed = new Database(source);
  insert(changed, "added", kml(["0,0 3,3"]));
  changed.exec(
    "UPDATE archive_entries SET state='withdrawn',generation=generation+1 WHERE id='tiny'",
  );
  changed.close();
  const target = await until(
    async () =>
      (await (
        await fetch(base + "/api/overview", { headers })
      ).json()) as OverviewStatus,
    (s) => !!s.version && !s.updating && s.version !== status.version,
  );
  const patchUrl =
    base +
    "/api/overview/catalog?version=" +
    target.version +
    "&base=" +
    status.version +
    "&since=";
  const delta = await (
    await fetch(patchUrl + status.snapshot, { headers })
  ).json();
  expect(delta).toMatchObject({
    base: status.version,
    snapshot: target.snapshot,
    removed: ["tiny"],
    upserts: [{ at: 0, entry: { id: "added" } }],
  });
  expect(Object.keys(delta.fragments)).toEqual(["added"]);
  expect(delta).not.toHaveProperty("entries");
  const fallback = await (
    await fetch(patchUrl + "0".repeat(64), { headers })
  ).json();
  expect(fallback.entries).toHaveLength(5);
});

it("overview dates use measured time before filename metadata and never invent missing time", async () => {
  const { source, cache } = await fixture({ date: null });
  const db = new Database(source);
  insert(
    db,
    "timed",
    '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><Placemark><gx:Track><when>2020-04-05T16:00:00.000001Z</when><when>2020-04-05T15:59:59Z</when><gx:coord>116 39 0</gx:coord><gx:coord>116.1 39 0</gx:coord></gx:Track></Placemark></Document></kml>',
  );
  db.close();
  const s = service(source, cache);
  const status = await ready(s);
  const m = await s.manifest(status.version!);
  expect(m.entries.find((e) => e.id === "normal")?.date).toBe("");
  expect(m.entries.find((e) => e.id === "timed")?.date).toBe("2020-04-06");
  expect(m.entries.find((e) => e.id === "timed")?.start_time_us).toBe(
    "1586102400000001",
  );
});

it("sorts complete start times including microseconds, with UTC+8 filename fallback and unknown dates last", () => {
  const row = (
    id: string,
    date: string,
    start_time_us?: string,
  ): OverviewEntry => ({
    id,
    date,
    start_time_us,
    name: id,
    entry: id,
    kind: "Default",
    sha256: "a".repeat(64),
    points: 1,
    segments: 1,
  });
  const rows = [
    row("a-later", "2020-04-06", "1586102400000002"),
    row("z-earlier", "2020-04-06", "1586102400000001"),
    row("filename", "2020-04-06"),
    row("unknown", ""),
    row("previous", "2020-04-05", "1586102399999999"),
  ];
  expect(
    [...rows]
      .sort((a, b) => compareOverviewEntries(a, b, "date-asc"))
      .map((e) => e.id),
  ).toEqual(["previous", "filename", "z-earlier", "a-later", "unknown"]);
  expect(
    [...rows]
      .sort((a, b) => compareOverviewEntries(a, b, "date-desc"))
      .map((e) => e.id),
  ).toEqual(["a-later", "z-earlier", "filename", "previous", "unknown"]);
});

it("rebuilds corrupt coordinate caches within budget and reuses valid results", async () => {
  const { source, cache } = await fixture(),
    stamp = readStamp(source);
  const request = {
    source,
    root: cache,
    crs: "wgs84" as const,
    stamp,
    fingerprint: fingerprint(stamp, "wgs84"),
    budget: LIMITS.buildBytes,
  };
  const warm = await buildOverview(request, () => {});
  const entry = warm.entries.find((value) => value.id === "normal")!;
  const file = objectPath(cache, entry.sha256),
    old = await readObject(cache, entry.sha256);
  old.distance_m = -1;
  const damaged = encodeObject(entry.sha256, old);
  await writeFile(file, damaged);
  const measure = vi.spyOn(geometry, "distance");
  await expect(
    buildOverview({ ...request, budget: 1 }, () => {}),
  ).rejects.toThrow("预算");
  expect(await readFile(file)).toEqual(damaged);
  expect(
    (await readdir(cache)).some((name) => name.startsWith("staging-")),
  ).toBe(false);
  measure.mockClear();
  const first = await buildOverview(request, () => {});
  expect(measure).toHaveBeenCalled();
  expect((await readObject(cache, entry.sha256)).distance_m).toBe(
    entry.distance_m,
  );
  expect(first.entries.find((value) => value.id === "normal")?.distance_m).toBe(
    entry.distance_m,
  );
  const updated = await readFile(file);
  measure.mockClear();
  await buildOverview(request, () => {});
  expect(measure).not.toHaveBeenCalled();
  expect(await readFile(file)).toEqual(updated);
});

it("keeps buffered dateline and tunnel candidates in order through spatial buckets", () => {
  const extent = (west: number, east: number) =>
    projected({ north: 1, south: -1, intervals: [[west, east]] });
  const fragments = [
    { hash: "east", visible: extent(179.999, 180) },
    { hash: "west", tunnels: extent(-180, -179.99) },
    { hash: "center", visible: extent(-0.1, 0.1) },
    { hash: "empty" },
  ];
  const lookup = createTileLookup(fragments);
  for (const z of [1, 4, 5, 8, 10, 12, 18, 8, 4]) {
    const n = 2 ** z;
    for (const x of [0, n - 1, n / 2, n / 2 - 1])
      for (const y of [0, n / 2 - 1, n / 2, n - 1])
        expect(lookup(z, x, y)).toEqual(intersectTile(fragments, z, x, y));
  }
});

it("keeps content identity across projections and rebuilds, and detects a restored branch at the same revision", async () => {
  const { source, cache } = await fixture();
  const s = service(source, cache);
  const original = await ready(s);
  expect(original.snapshot).toMatch(/^[0-9a-f]{64}$/);
  expect((await ready(s, "gcj02")).snapshot).toBe(original.snapshot);
  await s.retry("wgs84");
  const rebuilt = await ready(s, "wgs84", original.version);
  expect(rebuilt.snapshot).toBe(original.snapshot);
  const db = new Database(source);
  insert(db, "new", kml(["1,1 2,2"]));
  db.prepare("UPDATE archive_meta SET revision=?").run(original.revision);
  db.close();
  const next = await ready(s, "wgs84", rebuilt.version);
  expect(next.revision).toBe(original.revision);
  expect(next.snapshot).not.toEqual(original.snapshot);
  expect(next.summary?.entries).toBe(6);
});

it("reuses persisted members across restarts and repairs damage under the same cache budget", async () => {
  const { source, cache } = await fixture();
  const first = service(source, cache);
  const version = (await ready(first)).version!;
  const index = await first.samples(version, ["normal"], true, undefined, 2);
  await first.close();
  const dir = path.join(cache, "samples");
  const members = await readdir(dir);
  expect(members).toHaveLength(1);
  const file = path.join(dir, members[0]!);
  const before = await readFile(file);
  const time = (await stat(file)).mtimeMs;
  const warm = service(source, cache);
  expect(await warm.samples(version, ["normal"], true, undefined, 2)).toEqual(
    index,
  );
  await warm.close();
  expect((await stat(file)).mtimeMs).toBe(time);
  await writeFile(file, before.subarray(1));
  const repaired = service(source, cache);
  expect(
    await repaired.samples(version, ["normal"], true, undefined, 2),
  ).toEqual(index);
  expect(await readFile(file)).toEqual(before);
});

it("evicts only disposable members for new samples and respects the builder reservation", async () => {
  const { cache } = await fixture({ empty: true });
  const index = new OverviewCache(cache, 1024);
  await index.prepare();
  cleanup.push(() => index.close());
  const write = (key: string) =>
    index.saveSamples([{ key, bytes: new Uint8Array(600) }]);
  const list = () => readdir(path.join(cache, "samples"));
  await write("a");
  index.reserved = 512;
  await write("b");
  expect(await list()).toEqual(["a.sample"]);
  index.reserved = 0;
  await write("c");
  expect(await list()).toEqual(["c.sample"]);
  await index.room(800);
  expect(await list()).toEqual([]);
});
