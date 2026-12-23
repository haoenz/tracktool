import { expect, it } from "vitest";
import {
  filterOverview,
  localBounds,
} from "../../dist/node/shared/overview-query.js";
import { lightweightLine } from "../../dist/node/shared/lightweight-kml.js";
import type { GeometryCatalog } from "../../dist/node/shared/packed.js";
import type { OverviewEntry } from "../../dist/node/shared/overview.js";
function row(id: string, extra: Partial<OverviewEntry> = {}): OverviewEntry {
  return {
    id,
    name: id,
    entry: id + ".kml",
    kind: "Default",
    date: "2026-03-01",
    sha256: "a".repeat(64),
    points: 2,
    segments: 1,
    ...extra,
  };
}

it("filters tags, candidates and inclusive dates without losing microseconds or mutating the catalog", () => {
  const rows = [
    row("a", { start_time_us: "9007199254740992", tags: "Lake 湖" }),
    row("b", {
      start_time_us: "9007199254740993",
      kind: "Train",
      tags: "LAKE",
    }),
    row("c", { date: "", tags: "lake" }),
  ];
  const query = { q: "lake", from: "", to: "", sort: "date-desc" };
  const ids = (
    opts: Partial<typeof query> & { kinds?: string[] } = {},
    candidates?: Set<string>,
  ) => filterOverview(rows, { ...query, ...opts }, candidates).map((e) => e.id);
  expect(ids()).toEqual(["b", "a", "c"]);
  expect(ids({ sort: "date-asc" })).toEqual(["a", "b", "c"]);
  expect(
    ids({ from: "2026-03-01", to: "2026-03-01", kinds: ["Train", "Default"] }),
  ).toEqual(["b", "a"]);
  expect(ids({ q: "湖" })).toEqual(["a"]);
  expect(ids({ kinds: ["Train"] }, new Set(["a", "c"]))).toEqual([]);
  expect(ids({ sort: "name" }, new Set(["c", "a"]))).toEqual(["a", "c"]);
  expect(rows.map((e) => e.id)).toEqual(["a", "b", "c"]);
});
it("bounds wrap the dateline, include only visible fragments and fall back for missing data", () => {
  const catalog: GeometryCatalog = {
    archiveId: "test",
    version: "a".repeat(32),
    crs: "gcj02",
    entries: [row("a"), row("b", { error: "无数据" })],
    fragments: {
      a: {
        visible: {
          intervals: [
            [-180, -179],
            [179, 180],
          ],
          south: 3,
          north: 6,
        },
        tunnels: { intervals: [[177, 179]], south: 1, north: 7 },
      },
    },
  };
  expect(localBounds(catalog, ["a", "b"], false)).toEqual({
    bounds: [179, 3, 181, 6],
    count: 1,
    ids: ["a"],
  });
  expect(localBounds(catalog, undefined, true)).toEqual({
    bounds: [177, 1, 181, 7],
    count: 1,
  });
  expect(localBounds(catalog, [], true)).toEqual({
    bounds: null,
    count: 0,
    ids: [],
  });
  expect(localBounds(catalog, ["a", "missing"], true)).toBeUndefined();
  delete catalog.fragments.a;
  expect(localBounds(catalog, ["a"], false)).toBeUndefined();
});
it("keeps lightweight endpoints, repeated visits and aligned altitude samples", () => {
  const x = Float64Array.of(179, 179, 180, -179),
    y = new Float64Array(4);
  expect(lightweightLine(x, y).indices).toEqual([0, 2, 3]);
  expect(lightweightLine(x, y, 5, Float64Array.of(12, 13, 14, 15))).toEqual({
    xml: "<LineString><coordinates>179,0,12 -179,0,15</coordinates></LineString>",
    indices: [0, 3],
  });
  expect(lightweightLine(Float64Array.of(0, 1, 0, 0), y).indices).toEqual([
    0, 1, 2,
  ]);
  expect(lightweightLine(y, y, 5).xml).toContain(">0,0 0,0<");
  expect(Array.from(x)).toEqual([179, 179, 180, -179]);
});

it("keeps indexed candidates and sort results scoped to immutable catalog snapshots", () => {
  const rows = Array.from({ length: 120 }, (_, i) =>
    row(String(i), {
      start_time_us: String(9007199254740992n + BigInt(i)),
      kind: i % 2 ? "Train" : "Default",
      tags: i % 3 ? "山" : "湖",
    }),
  );
  const query = { q: "", from: "", to: "", sort: "date-desc" };
  const original = filterOverview(rows, query);
  original.reverse();
  expect(filterOverview(rows, query)[0]!.id).toBe("119");
  const subset = new Set(["missing", "0", "3", "6", "10", "11"]);
  for (const sort of ["date-desc", "name", "date-asc"]) {
    const q = { ...query, sort };
    const all = filterOverview(rows, q);
    const selected = filterOverview(
      rows,
      { ...q, q: "湖", kinds: ["Default"] },
      subset,
    );
    expect(selected).toEqual(
      all.filter(
        (e) => subset.has(e.id) && e.kind === "Default" && e.tags === "湖",
      ),
    );
    expect(filterOverview(rows, { ...q, q: "山" })).toEqual(
      all.filter((e) => e.tags === "山"),
    );
    expect(filterOverview(rows, q, new Set())).toEqual([]);
  }
  const next = [
    ...rows.slice(1),
    row("added", { start_time_us: "9999999999999999" }),
  ];
  expect(filterOverview(next, query)[0]!.id).toBe("added");
  expect(
    filterOverview(next, query, new Set(["added", "0"])).map((e) => e.id),
  ).toEqual(["added"]);
  expect(
    filterOverview(rows, query, new Set(["added", "0"])).map((e) => e.id),
  ).toEqual(["0"]);
});
