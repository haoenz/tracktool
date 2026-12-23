import {
  trackDetail,
  trackHistory,
} from "../../dist/node/infrastructure/archive/track-reader.js";
import Database from "better-sqlite3";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type {
  EntrySnapshot,
  Presentation,
} from "../../dist/node/domain/track-version.js";
import {
  rawObject,
  transaction,
} from "../../dist/node/infrastructure/archive/database.js";
import {
  fullBackup,
  restoreBackup,
} from "../../dist/node/infrastructure/archive/full-backup.js";
import {
  VersionStore,
  archiveId,
  currentEntry,
  type PublishRequest,
} from "../../dist/node/infrastructure/archive/versions.js";
import {
  ArchiveWriter,
  addEntry,
} from "../../dist/node/infrastructure/archive/writer.js";
import { digest } from "../../dist/node/infrastructure/durable-files.js";
import { readManifest } from "../../dist/node/infrastructure/xml/manifest.js";

const directories: string[] = [];
function temporary() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tracktool-versions-"));
  directories.push(dir);
  return dir;
}
afterEach(() => {
  directories
    .splice(0)
    .forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const kml = (coordinates = "120,30 121,31") =>
  Buffer.from(
    `<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><LineString><coordinates>${coordinates}</coordinates></LineString></Placemark></Document></kml>`,
  );
const raw = kml();
function rows(file: string, sql: string): unknown[] {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}
function logical(file: string): unknown {
  const db = new Database(file, { readonly: true });
  try {
    return {
      schema: db.pragma("user_version", { simple: true }),
      tables: (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
          )
          .all() as { name: string }[]
      ).map(({ name }) => ({
        name,
        rows: db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
      })),
    };
  } finally {
    db.close();
  }
}
async function initialized() {
  const directory = temporary(),
    file = path.join(directory, "archive.sqlite3"),
    writer = new ArchiveWriter();
  await writer.init(directory);
  const entry = transaction(file, true, (db) => {
    const e = addEntry(db, "a.kml", raw, "Train");
    return currentEntry(db, e.id);
  });
  return {
    directory,
    file,
    writer,
    entry,
    store: new VersionStore(file),
    archive: transaction(file, false, archiveId),
  };
}
function change(
  archive: string,
  input: EntrySnapshot,
  key: string,
  bytes = kml("120,30 122,32"),
): PublishRequest {
  return {
    archive_id: archive,
    request_key: key,
    kind: "prune",
    algorithm_version: "test-v1",
    params: {},
    inputs: [input],
    outputs: [
      {
        kind: "version",
        entry_id: input.entry_id,
        path: input.path,
        category: input.category,
        raw: bytes,
      },
    ],
  };
}
function settings(file: string, entry: EntrySnapshot): Presentation {
  return trackDetail(
    file,
    entry.entry_id,
    entry.version_id,
    entry.presentation_id,
  ).settings;
}
it("locates mixed geometries without treating untimed lines as hand drawing or changing bytes", () => {
  const bytes = Buffer.from(
    `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><!-- comment --><Placemark><MultiGeometry><gx:MultiTrack><gx:Track><when>2026-01-01T00:00:00Z</when><gx:coord>120 30</gx:coord><gx:coord>121 31</gx:coord></gx:Track></gx:MultiTrack><LineString><coordinates>121,31 122,32</coordinates></LineString></MultiGeometry></Placemark></Document></kml>`,
  );
  const manifest = readManifest(bytes, String);
  expect(manifest.status).toBe("ready");
  expect(
    manifest.segments.map((s) => [
      s.locator,
      s.geometry_kind,
      s.point_count,
      s.time_status,
      s.source_kind,
    ]),
  ).toEqual([
    [[0, 0, 0, 0, 0], "gx:Track", 2, "mismatch", "unknown"],
    [[0, 0, 0, 1], "LineString", 2, "absent", "unknown"],
  ]);
});
it("rolls back all logical tables on a late publication failure and permits a clean retry", async () => {
  const { file, entry, store, archive } = await initialized();
  const request = change(archive, entry, "late-failure");
  const before = logical(file);
  const db = new Database(file);
  try {
    db.exec(`CREATE TRIGGER fail_effect BEFORE INSERT ON track_operation_effects
      BEGIN SELECT RAISE(ABORT, 'fixture effect failed'); END`);
    expect(() => store.publish(request)).toThrow("fixture effect failed");
    expect(logical(file)).toEqual(before);
    db.exec("DROP TRIGGER fail_effect");
  } finally {
    db.close();
  }
  const committed = store.publish(request);
  expect(store.publish(request)).toEqual(committed);
  expect(store.history(entry.entry_id)).toHaveLength(2);
});
it("rejects a competing writer's stale snapshot without changing the winner's receipt", async () => {
  const { file, entry, store, archive } = await initialized();
  const other = new VersionStore(file);
  const losing = change(
    archive,
    other.current(entry.entry_id),
    "second",
    kml("120,30 123,33"),
  );
  const winning = change(archive, entry, "first");
  const committed = store.publish(winning);
  const after = logical(file);
  expect(() => other.publish(losing)).toThrow("预览后轨迹已变化");
  expect(other.publish(winning)).toEqual(committed);
  expect(logical(file)).toEqual(after);
});
it("keeps versions and deduplicates objects, rejects stale refs and replays request keys", async () => {
  const { file, store, entry, archive } = await initialized(),
    request = change(archive, entry, "edit");
  const result = store.publish(request),
    updated = result.entries[0]!;
  expect(store.publish(request)).toEqual(result);
  expect(store.history(entry.entry_id)).toHaveLength(2);
  expect(Buffer.from(store.read(entry.version_id))).toEqual(raw);
  expect(() =>
    store.publish({ ...request, params: { different: true } }),
  ).toThrow("幂等标识");
  expect(() => store.publish({ ...request, request_key: "stale" })).toThrow(
    "预览后轨迹已变化",
  );
  expect(() =>
    store.publish({
      ...change(archive, updated, "wrong-archive"),
      archive_id: "other",
    }),
  ).toThrow("轨迹库已切换");
  const restored = store.restoreVersion(
    archive,
    updated,
    entry.version_id,
    entry.presentation_id,
    "restore-version",
  );
  expect(
    store.restoreVersion(
      archive,
      updated,
      entry.version_id,
      entry.presentation_id,
      "restore-version",
    ),
  ).toEqual(restored);
  expect(store.history(entry.entry_id)).toHaveLength(3);
  expect(rows(file, "SELECT sha256 FROM kml_objects")).toHaveLength(2);
  expect(restored.entries[0]!.sha256).toBe(entry.sha256);
  expect(restored.entries[0]!.version_id).not.toBe(entry.version_id);
});
it("stores presentation snapshots separately and rolls invalid settings back completely", async () => {
  const { file, store, entry, archive } = await initialized(),
    initial = settings(file, entry),
    before = logical(file);
  const request: PublishRequest = {
    archive_id: archive,
    request_key: "settings",
    kind: "presentation",
    algorithm_version: "test-v1",
    params: {},
    inputs: [entry],
    outputs: [
      {
        kind: "presentation",
        entry_id: entry.entry_id,
        settings: { ...initial, order: [] },
      },
    ],
  };
  expect(() => store.publish(request)).toThrow("每个版本片段一次");
  expect(logical(file)).toEqual(before);
  request.outputs = [
    {
      kind: "presentation",
      entry_id: entry.entry_id,
      settings: { ...initial, ignored: [...initial.order] },
    },
  ];
  const output = store.publish(request).entries[0]!;
  expect(output.version_id).toBe(entry.version_id);
  expect(output.generation).toBe(2);
  expect(settings(file, entry)).toEqual(initial);
  expect(settings(file, output).ignored).toEqual(initial.order);
  expect(rows(file, "SELECT * FROM kml_objects")).toHaveLength(1);
});
it("checks superseded split sources and prefers an active match without reserving skipped names", async () => {
  const { directory, file, store, entry, archive, writer } =
    await initialized();
  const split = store.publish({
    archive_id: archive,
    request_key: "split-source",
    kind: "split_journey",
    algorithm_version: "test",
    params: {},
    inputs: [entry],
    outputs: [
      {
        kind: "version",
        path: "first.kml",
        category: "Train",
        raw: kml("120,30 120.5,30.5"),
      },
      {
        kind: "version",
        path: "second.kml",
        category: "Train",
        raw: kml("120.5,30.5 121,31"),
      },
      { kind: "state", entry_id: entry.entry_id, state: "superseded" },
    ],
  });
  const source = path.join(directory, "copy.kml");
  writeFileSync(source, raw);
  const copy = {
    source,
    member: "copy.kml",
    category: null,
    sha256: entry.sha256,
  };
  const request = { kind: "push" as const, database: file, entries: [copy] };
  const before = logical(file);
  const skipped = await writer.push(request);
  expect(skipped.imported?.entries).toEqual([
    {
      id: entry.entry_id,
      created: false,
      inactive: true,
      reason: "与「a.kml」的历史版本（第 1 版）重复",
      duplicate: {
        kind: "history",
        filename: "a.kml",
        version: 1,
        hasMultipleVersions: false,
      },
    },
  ]);
  expect(logical(file)).toEqual(before);
  const active = split.entries[0]!;
  store.publish(change(archive, active, "edit-first", raw));
  const other = path.join(directory, "other.kml");
  const bytes = kml("100,30 101,31");
  writeFileSync(other, bytes);
  const result = await writer.push({
    ...request,
    entries: [copy, { ...copy, source: other, sha256: digest(bytes) }],
  });
  expect(result.imported?.entries).toEqual([
    {
      id: active.entry_id,
      created: false,
      reason: "与「first.kml」的当前版本重复",
      duplicate: {
        kind: "current",
        filename: "first.kml",
        version: 2,
        hasMultipleVersions: true,
      },
    },
    { id: expect.any(String), created: true },
  ]);
});

it("publishes and restores a split group atomically and protects later edits", async () => {
  const { file, store, entry, archive } = await initialized(),
    initial = logical(file);
  const request: PublishRequest = {
    archive_id: archive,
    request_key: "split",
    kind: "split_journey",
    algorithm_version: "test-v1",
    params: {},
    inputs: [entry],
    outputs: [
      { kind: "version", path: "a.kml", category: "Train", raw },
      { kind: "state", entry_id: entry.entry_id, state: "superseded" },
    ],
  };
  expect(() => store.publish(request)).toThrow();
  expect(logical(file)).toEqual(initial);
  request.outputs = [
    { kind: "version", path: "first.kml", category: "Train", raw },
    {
      kind: "version",
      path: "second.kml",
      category: "Default",
      raw: kml("122,32 123,33"),
    },
    { kind: "state", entry_id: entry.entry_id, state: "superseded" },
  ];
  const result = store.publish(request);
  expect(
    rows(file, "SELECT path FROM active_archive_entries ORDER BY path"),
  ).toEqual([{ path: "first.kml" }, { path: "second.kml" }]);
  expect(() =>
    store.restore(
      archive,
      result.operation_id,
      "incomplete",
      result.entries.slice(1),
    ),
  ).toThrow("完整的操作组");
  const restored = store.restore(
    archive,
    result.operation_id,
    "undo",
    result.entries,
  );
  expect(
    store.restore(archive, result.operation_id, "undo", result.entries),
  ).toEqual(restored);
  expect(rows(file, "SELECT path FROM active_archive_entries")).toEqual([
    { path: "a.kml" },
  ]);
  const redone = store.restore(
    archive,
    restored.operation_id,
    "redo",
    restored.entries,
  );
  const modified = store.publish(
    change(
      archive,
      redone.entries.find((e) => e.path === "first.kml")!,
      "later",
    ),
  );
  expect(() =>
    store.restore(
      archive,
      redone.operation_id,
      "unsafe",
      redone.entries.map(
        (e) => modified.entries.find((m) => m.entry_id === e.entry_id) ?? e,
      ),
    ),
  ).toThrow("操作组已变化");
});
it("supplements provenance without making the display revision dirty; rejects cycles and wrong source hashes", async () => {
  const { file, store, entry, archive } = await initialized(),
    changed = store.publish(change(archive, entry, "edit")).entries[0]!;
  const sourceSegment = settings(file, entry).order[0]!,
    outputSegment = settings(file, changed).order[0]!;
  const before = new ArchiveWriter().status(file);
  const link = {
    archive_id: archive,
    request_key: "link",
    locations: [
      {
        version_id: entry.version_id,
        sha256: entry.sha256,
        location: {
          container: "/external/original.kml",
          member: null,
          display_name: "original.kml",
          source_role: "verified_original" as const,
          evidence: { method: "byte comparison" },
        },
      },
    ],
    lineage: [
      {
        version_id: changed.version_id,
        segment_id: outputSegment,
        source: {
          source_version_id: entry.version_id,
          source_segment_id: sourceSegment,
          start: 0,
          end_exclusive: 2,
          evidence_kind: "manual" as const,
          evidence: { checked: true },
        },
      },
    ],
  };
  store.linkSources(link);
  const after = new ArchiveWriter().status(file);
  expect(after.revision).toBe(before.revision);
  expect(after.storage_revision!).toBeGreaterThan(before.storage_revision!);
  const state = logical(file);
  expect(() =>
    store.linkSources({
      ...link,
      request_key: "wrong",
      locations: [{ ...link.locations[0]!, sha256: "0".repeat(64) }],
    }),
  ).toThrow("来源内容与存储版本不匹配");
  expect(() =>
    store.linkSources({
      ...link,
      request_key: "cycle",
      locations: [],
      lineage: [
        {
          version_id: entry.version_id,
          segment_id: sourceSegment,
          source: {
            ...link.lineage[0]!.source,
            source_version_id: changed.version_id,
            source_segment_id: outputSegment,
          },
        },
      ],
    }),
  ).toThrow("cyclic");
  expect(() =>
    store.linkSources({
      ...link,
      request_key: "bounds",
      locations: [],
      lineage: [
        {
          ...link.lineage[0]!,
          source: { ...link.lineage[0]!.source, end_exclusive: 3 },
        },
      ],
    }),
  ).toThrow("exceeds segment");
  expect(logical(file)).toEqual(state);
});
it("enforces immutable history and matching entry/version/presentation ownership", async () => {
  const { file, store, entry, archive } = await initialized();
  store.publish(change(archive, entry, "edit"));
  for (const sql of [
    "DELETE FROM archive_entries",
    "DELETE FROM track_versions",
    "UPDATE track_versions SET origin='imported'",
    "UPDATE kml_objects SET raw_size=0",
    "DELETE FROM kml_objects",
    "UPDATE archive_entries SET generation=generation+1,current_presentation_id='missing'",
    "UPDATE archive_entries SET path='different.kml',generation=generation+1",
  ]) {
    const before = logical(file);
    expect(() => transaction(file, true, (db) => db.exec(sql))).toThrow();
    expect(logical(file)).toEqual(before);
  }
});
it("verifies full WAL snapshots and restores all logical tables into a new library", async () => {
  const { file, directory, store, entry, archive } = await initialized();
  store.publish(change(archive, entry, "edit"));
  const holding = new Database(file);
  holding.pragma("journal_mode=WAL");
  holding
    .prepare("UPDATE archive_meta SET revision=revision+1 WHERE singleton=1")
    .run();
  const expected = logical(file),
    backup = path.join(directory, "full.sqlite3");
  await fullBackup(file, backup);
  expect(logical(backup)).toEqual(expected);
  const target = path.join(directory, "restored");
  await restoreBackup(backup, target);
  expect(logical(path.join(target, "archive.sqlite3"))).toEqual(expected);
  await expect(fullBackup(file, backup)).rejects.toThrow("never overwritten");
  await expect(restoreBackup(backup, target)).rejects.toThrow("new or empty");
  holding.close();
});
it.each(["backup-snapshot", "backup-published", "restore-published"] as const)(
  "keeps the source intact and cleans publication after %s failure",
  async (point) => {
    const { file, directory } = await initialized(),
      before = logical(file),
      output = path.join(directory, "full.sqlite3");
    const fail = (p: string) => {
      if (p === point) throw new Error("disk failure");
    };
    if (point === "restore-published") {
      await expect(
        restoreBackup(file, path.join(directory, "restored"), fail),
      ).rejects.toThrow("disk failure");
      expect(
        existsSync(path.join(directory, "restored", "archive.sqlite3")),
      ).toBe(false);
    } else {
      await expect(fullBackup(file, output, fail)).rejects.toThrow(
        "disk failure",
      );
      expect(existsSync(output)).toBe(false);
    }
    expect(logical(file)).toEqual(before);
    transaction(file, false, (db) =>
      expect(Buffer.from(rawObject(db, digest(raw)))).toEqual(raw),
    );
  },
);

it("retains source-only originals outside the active catalog", async () => {
  const { file, store, archive } = await initialized();
  const imported = store.publish({
    archive_id: archive,
    request_key: "earlier",
    kind: "import",
    algorithm_version: "test-v1",
    params: {},
    inputs: [],
    outputs: [
      {
        kind: "version",
        path: "original.kml",
        category: null,
        raw: kml("118,28 119,29"),
        origin: "imported",
        state: "source_only",
      },
    ],
  }).entries[0]!;
  expect(rows(file, "SELECT path FROM active_archive_entries")).toEqual([
    { path: "a.kml" },
  ]);
  expect(Buffer.from(store.read(imported.version_id))).toEqual(
    kml("118,28 119,29"),
  );
});

it("refuses stale recovery intents before publishing a target and blocks edits while pending", async () => {
  const { file, directory, writer, store, entry, archive } =
    await initialized();
  const output = path.join(directory, "out");
  transaction(file, true, (db) =>
    db
      .prepare(
        "INSERT INTO file_operations VALUES ('pending','push',?,?,NULL,?,?)",
      )
      .run(
        entry.entry_id,
        entry.sha256,
        path.join(output, "a.kml"),
        entry.generation,
      ),
  );
  expect(() => store.publish(change(archive, entry, "blocked"))).toThrow(
    "未完成的文件操作",
  );
  transaction(file, true, (db) =>
    db
      .prepare("UPDATE archive_entries SET generation=generation+1 WHERE id=?")
      .run(entry.entry_id),
  );
  await expect(writer.recover(file)).rejects.toThrow("预览后轨迹已变化");
  expect(existsSync(path.join(output, "a.kml"))).toBe(false);
  expect(writer.status(file).pending).toBe(1);
});

it("paginates versions independently of the 100 newest presentations per version, breaking ties by rowid", async () => {
  const { file, store, archive, entry } = await initialized();
  let current = entry;
  for (let i = 0; i < 50; i++) {
    current = store.publish(
      change(archive, current, "version-" + i, kml("120,30 121," + (i + 1))),
    ).entries[0]!;
  }
  const stamp = "2099-01-01T00:00:00.000Z";
  transaction(file, true, (db) => {
    const copy = db.prepare(`INSERT INTO track_presentations
      (id,version_id,operation_id,created_at,settings_json,settings_sha256)
      SELECT ?,version_id,operation_id,?,settings_json,settings_sha256 FROM track_presentations WHERE id=?`);
    for (let i = 0; i < 105; i++)
      copy.run("tie-" + i, stamp, current.presentation_id);
    copy.run("older", "2000-01-01T00:00:00.000Z", current.presentation_id);
  });
  const page = trackHistory(file, entry.entry_id);
  expect(page.next_cursor).toBe(50);
  expect(page.versions.map((v) => v.version_no)).toEqual(
    Array.from({ length: 50 }, (_, i) => 51 - i),
  );
  expect(page.versions[0]!.presentations).toEqual(
    Array.from({ length: 100 }, (_, i) => ({
      id: "tie-" + (104 - i),
      created_at: stamp,
    })),
  );
  expect(
    page.versions.slice(1).every((v) => v.presentations.length === 1),
  ).toBe(true);
  const last = trackHistory(file, entry.entry_id, page.next_cursor!);
  expect(last.next_cursor).toBeNull();
  expect(last.versions).toMatchObject([
    { id: entry.version_id, presentations: [{ id: entry.presentation_id }] },
  ]);
  expect(trackHistory(file, entry.entry_id, 51)).toEqual({
    versions: [],
    next_cursor: null,
  });
});
