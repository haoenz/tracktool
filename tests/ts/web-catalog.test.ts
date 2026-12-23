import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type {
  OverviewEntry,
  OverviewStatus,
} from "../../src/shared/overview.js";
import {
  snapshotInput,
  type GeometryCatalog,
} from "../../src/shared/packed.js";
import {
  decodeCatalogResponse,
  matchesCatalog,
  parseCatalog,
} from "../../src/web/cache/catalog.js";

const entry = (id: string): OverviewEntry => ({
  id,
  name: id,
  entry: id + ".kml",
  date: "",
  kind: "track",
  points: 2,
  segments: 1,
  sha256: "a".repeat(64),
});
const snapshot = (entries: OverviewEntry[]) =>
  createHash("sha256").update(snapshotInput("archive", entries)).digest("hex");
const entries = [entry("a"), entry("b"), entry("c")];
const base: GeometryCatalog = {
  version: "1".repeat(32),
  archiveId: "archive",
  crs: "wgs84",
  snapshot: snapshot(entries),
  entries,
  fragments: { a: {}, b: {}, c: {} },
};
const status: OverviewStatus = {
  state: "ready",
  version: "2".repeat(32),
  snapshot: base.snapshot,
  archiveId: base.archiveId,
  crs: "gcj02",
  updating: false,
  maxZoom: 12,
  summary: { entries: 3, valid: 3, invalid: 0, points: 6 },
};
const projection = {
  base: base.version,
  version: status.version,
  archiveId: base.archiveId,
  crs: status.crs,
  snapshot: status.snapshot,
  fragments: base.fragments,
};
it("requires unique catalog IDs and extents for every readable track", () => {
  expect(() =>
    parseCatalog({ ...base, entries: [entry("a"), entry("a")] }),
  ).toThrow("条目不匹配");
  expect(() => parseCatalog({ ...base, fragments: {} })).toThrow("条目不匹配");
});
it("reuses entries only for a projection switch with the same snapshot", async () => {
  const result = await decodeCatalogResponse(projection, status, base);
  expect(result.entries).toEqual(entries);
  expect(matchesCatalog(result, status)).toBe(true);
  expect(matchesCatalog(result, { ...status, archiveId: "other" })).toBe(false);
  await expect(
    decodeCatalogResponse(
      projection,
      { ...status, snapshot: "3".repeat(64) },
      base,
    ),
  ).rejects.toThrow("基准内容不匹配");
});
it("applies final positions and removes stale fragments without changing the base", async () => {
  const updated = [entry("d"), entry("a"), entry("c")];
  const changed = { ...status, crs: base.crs, snapshot: snapshot(updated) };
  const patch = {
    ...projection,
    crs: changed.crs,
    snapshot: changed.snapshot,
    since: base.snapshot,
    removed: ["b"],
    upserts: [{ at: 0, entry: entry("d") }],
    fragments: { d: {} },
  };
  const result = await decodeCatalogResponse(patch, changed, base);
  expect(result.entries).toEqual(updated);
  expect(result.fragments).toEqual({ a: {}, c: {}, d: {} });
  expect(Object.keys(base.fragments)).toEqual(["a", "b", "c"]);
  await expect(
    decodeCatalogResponse(
      { ...patch, upserts: [{ at: 3, entry: entry("d") }] },
      changed,
      base,
    ),
  ).rejects.toThrow("增量位置无效");
  await expect(
    decodeCatalogResponse({ ...patch, snapshot: base.snapshot }, changed, base),
  ).rejects.toThrow("增量校验失败");
});
