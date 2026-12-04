import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  readTransaction,
  transaction,
} from "../../dist/node/infrastructure/archive/database.js";
import {
  fullBackup,
  restoreBackup,
} from "../../dist/node/infrastructure/archive/full-backup.js";
import {
  applyRollback,
  previewRollback,
} from "../../dist/node/infrastructure/archive/rollback.js";
import {
  trackDetail,
  trackTimeline,
} from "../../dist/node/infrastructure/archive/track-reader.js";
import { VersionStore } from "../../dist/node/infrastructure/archive/versions.js";
import {
  ArchiveWriter,
  addEntry,
} from "../../dist/node/infrastructure/archive/writer.js";
import type { EntrySnapshot } from "../../dist/node/shared/track-edit.js";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const raw = (longitude: number) =>
  Buffer.from(
    `<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><MultiGeometry><LineString><coordinates>120,30 121,31</coordinates></LineString><LineString><coordinates>122,32 ${longitude},33</coordinates></LineString></MultiGeometry></Placemark></kml>`,
  );

async function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tracktool-rollback-"));
  directories.push(dir);
  await new ArchiveWriter().init(dir);
  const file = path.join(dir, "archive.sqlite3");
  const { id } = transaction(file, true, (db) =>
    addEntry(db, "original.kml", raw(123), "Default"),
  );
  const original = trackDetail(file, id);
  const store = new VersionStore(file);
  const edit = (key: string, input: EntrySnapshot, longitude: number) =>
    store.publish({
      archive_id: original.archive_id,
      request_key: key,
      kind: "prune",
      algorithm_version: "test",
      params: {},
      inputs: [input],
      outputs: [
        {
          kind: "version",
          entry_id: id,
          path: input.path,
          category: input.category,
          raw: raw(longitude),
        },
      ],
    });
  const history = () => trackTimeline(file, id).events;
  return { dir, file, id, original, store, edit, history };
}

it("keeps the chosen snapshot, deletes the newer operations and only removes unreferenced objects", async () => {
  const { dir, file, id, original, store, edit, history } = await fixture();
  const version = edit("edit-one", original.entry, 124).entries[0]!;
  const { settings } = trackDetail(file, id);
  const [from, to] = settings.order;
  const display = (key: string, input: EntrySnapshot, tunnel: boolean) =>
    store.publish({
      archive_id: original.archive_id,
      request_key: key,
      kind: "presentation",
      algorithm_version: "test",
      params: {},
      inputs: [input],
      outputs: [
        {
          kind: "presentation",
          entry_id: id,
          settings: {
            ...settings,
            gaps: tunnel ? [{ from: from!, to: to!, reason: "tunnel" }] : [],
          },
        },
      ],
    });
  const target = display("set-tunnel", version, true);
  const retained = history().map((event) => event.id);
  const displayAgain = display("clear-tunnel", target.entries[0]!, false);
  const newer = edit("edit-two", displayAgain.entries[0]!, 125);
  const latest = edit("edit-three", newer.entries[0]!, 126);
  const shared = transaction(file, true, (db) =>
    addEntry(db, "shared.kml", raw(125), "Default"),
  );
  const preview = previewRollback(file, id, target.operation_id);
  expect(preview).toMatchObject({
    versions: 2,
    presentations: 3,
    blockers: [],
  });
  expect(preview.operations.map((event) => event.id)).toEqual([
    latest.operation_id,
    newer.operation_id,
    displayAgain.operation_id,
  ]);

  const before = path.join(dir, "before.sqlite3");
  await fullBackup(file, before);
  const result = applyRollback(file, preview.request);
  expect(result.entry).toEqual({
    ...target.entries[0]!,
    generation: latest.entries[0]!.generation + 1,
  });
  expect(trackDetail(file, id).settings.gaps).toEqual([
    { from, to, reason: "tunnel" },
  ]);
  expect(history().map(({ id, current }) => ({ id, current }))).toEqual(
    retained.map((id, i) => ({ id, current: i === 0 })),
  );
  expect(store.history(id)).toHaveLength(2);
  expect(store.read(result.entry.version_id)).toEqual(raw(124));
  expect(store.read(store.current(shared.id).version_id)).toEqual(raw(125));
  readTransaction(file, (db) => {
    expect(
      db
        .prepare("SELECT request_key FROM track_operations ORDER BY rowid")
        .all(),
    ).toHaveLength(4);
    expect(
      db
        .prepare(
          "SELECT 1 FROM track_operations WHERE request_key IN ('clear-tunnel','edit-two','edit-three')",
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare("SELECT 1 FROM kml_objects WHERE sha256=?")
        .get(latest.entries[0]!.sha256),
    ).toBeUndefined();
    expect(db.prepare("SELECT * FROM track_deletions").all()).toEqual([]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });
  expect(new VersionStore(before).history(id)).toHaveLength(4);
  const after = path.join(dir, "after.sqlite3");
  await fullBackup(file, after);
  const restored = path.join(dir, "restored");
  await restoreBackup(after, restored);
  expect(
    new VersionStore(path.join(restored, "archive.sqlite3")).current(id),
  ).toEqual(result.entry);
  expect(() => edit("old-draft", target.entries[0]!, 127)).toThrow(
    "轨迹已变化",
  );
  expect(() => applyRollback(file, preview.request)).toThrow("当前状态");
  const next = edit("new-draft", result.entry, 128);
  expect(
    history()
      .map((event) => [event.id, event.current])
      .slice(0, 2),
  ).toEqual([
    [next.operation_id, true],
    [target.operation_id, false],
  ]);
});

it("does not change anything on failure and rejects a plan after an intervening save", async () => {
  const { file, id, original, edit, history } = await fixture();
  const target = history()[0]!.id;
  const recent = edit("first", original.entry, 124);
  const snapshot = () => readTransaction(file, (db) => db.serialize());
  const before = snapshot();
  const plan = previewRollback(file, id, target);
  expect(snapshot()).toEqual(before);
  expect(() =>
    applyRollback(file, plan.request, () => {
      throw new Error("injected");
    }),
  ).toThrow("injected");
  expect(snapshot()).toEqual(before);
  edit("later", recent.entries[0]!, 125);
  const changed = snapshot();
  expect(() => applyRollback(file, plan.request)).toThrow("重新检查回退范围");
  expect(snapshot()).toEqual(changed);
});

it("blocks an existing preview when a newer version becomes another journey's source", async () => {
  const { file, id, original, store, edit, history } = await fixture();
  const target = history()[0]!.id;
  const newer = edit("first", original.entry, 124).entries[0]!;
  const plan = previewRollback(file, id, target);
  store.publish({
    archive_id: original.archive_id,
    request_key: "downstream",
    kind: "compose",
    algorithm_version: "test",
    params: {},
    inputs: [newer],
    outputs: [
      {
        kind: "version",
        path: "derived.kml",
        category: "Default",
        raw: raw(125),
      },
    ],
  });
  expect(() => applyRollback(file, plan.request)).toThrow("重新检查回退范围");
  const blocked = previewRollback(file, id, target);
  expect(blocked.blockers).toContain("关联行程「derived.kml」涉及待删除历史。");
  expect(() => applyRollback(file, blocked.request)).toThrow("derived.kml");
  expect(store.current(id)).toEqual(newer);
});

it("blocks crossing a split even after its original journey is restored", async () => {
  const { file, id, original, store, history } = await fixture();
  const target = history()[0]!.id;
  const split = store.publish({
    archive_id: original.archive_id,
    request_key: "split",
    kind: "split_journey",
    algorithm_version: "test",
    params: {},
    inputs: [original.entry],
    outputs: [
      { kind: "state", entry_id: id, state: "source_only" },
      {
        kind: "version",
        path: "split.kml",
        category: "Default",
        raw: raw(124),
      },
    ],
  });
  store.restore(
    original.archive_id,
    split.operation_id,
    "undo-split",
    split.entries,
  );
  const before = store.current(id);
  const blocked = previewRollback(file, id, target);
  expect(blocked.blockers).toEqual(
    expect.arrayContaining([
      "回退范围包含拆分行程操作。",
      "关联行程「split.kml」涉及待删除历史。",
    ]),
  );
  expect(() => applyRollback(file, blocked.request)).toThrow("拆分行程");
  expect(store.current(id)).toEqual(before);
});
