import { hashJson } from "../../dist/node/infrastructure/archive/identity.js";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AppError } from "../../dist/node/domain/errors.js";
import { DEFAULTS } from "../../dist/node/domain/config.js";
import {
  readTransaction,
  transaction,
} from "../../dist/node/infrastructure/archive/database.js";
import { downloadBytes } from "../../dist/node/infrastructure/archive/download.js";
import { EditPreviews } from "../../dist/node/infrastructure/archive/edit-previews.js";
import * as durable from "../../dist/node/infrastructure/durable-files.js";
import {
  operationDetail,
  trackDetail,
  trackHistory,
  trackTimeline,
} from "../../dist/node/infrastructure/archive/track-reader.js";
import { VersionStore } from "../../dist/node/infrastructure/archive/versions.js";
import {
  ArchiveWriter,
  addEntry,
} from "../../dist/node/infrastructure/archive/writer.js";
import { ArchiveClient } from "../../dist/node/infrastructure/archive/client.js";
import { BusinessRunner } from "../../dist/node/infrastructure/work-runner.js";
import { WorkFiles } from "../../dist/node/infrastructure/work-files.js";
import { TaskQueue } from "../../dist/node/infrastructure/task-queue.js";
import { SqliteTasks } from "../../dist/node/infrastructure/task-store.js";
import { XmlWorkers } from "../../dist/node/infrastructure/xml/client.js";
import { createApp } from "../../dist/node/server/app.js";
import type { WorkRunner } from "../../dist/node/services/work-ports.js";
import {
  EditRequestSchema,
  type EditPreview,
  type EditRequest,
  type VersionRef,
} from "../../dist/node/shared/track-edit.js";
import type { WorkTask } from "../../dist/node/shared/work.js";
import { WorkRequestSchema } from "../../dist/node/shared/work.js";

const cleanup: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const raw = Buffer.from(
  '<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>A</name><LineString><coordinates>120,30 120.01,30 120.02,30 120.03,30</coordinates></LineString></Placemark><Placemark><name>B</name><LineString><coordinates>120.04,30 120.05,30</coordinates></LineString></Placemark></Document></kml>',
);
const ref = (e: VersionRef): VersionRef => ({
  entry_id: e.entry_id,
  version_id: e.version_id,
  presentation_id: e.presentation_id,
  generation: e.generation,
  sha256: e.sha256,
});
async function fixture(input = raw) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tracktool-p3-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await new ArchiveWriter().init(dir);
  const file = path.join(dir, "archive.sqlite3"),
    state = path.join(dir, "tasks.sqlite3");
  const id = transaction(
    file,
    true,
    (db) => addEntry(db, "Default/2026-10-01 A.kml", input, "Default").id,
  );
  let now = Date.now();
  const previews = new EditPreviews(state, () => now);
  cleanup.push(() => previews.close());
  const detail = trackDetail(file, id),
    version = new VersionStore(file);
  const request = (operation: EditRequest["operation"]): EditRequest =>
    EditRequestSchema.parse(
      operation.kind === "restore_group"
        ? { schema: 1, archive_id: detail.archive_id, operation }
        : {
            schema: 1,
            archive_id: detail.archive_id,
            target: ref(detail.entry),
            operation,
          },
    );
  const split = () =>
    request({
      kind: "split_segment",
      segment_id: detail.segments[0]!.segment_id,
      after_point_indices: [1],
    });
  return {
    dir,
    file,
    state,
    id,
    previews,
    detail,
    version,
    request,
    split,
    expire: () => {
      now += 86400001;
    },
  };
}
const apply = (p: EditPreview, key = `apply:${p.preview_id}`) => ({
  schema: 1 as const,
  archive_id: p.archive_id,
  preview_id: p.preview_id,
  preview_sha256: p.preview_sha256,
  request_key: key,
});
function snap(file: string) {
  return readTransaction(file, (db) => ({
    entries: db.prepare("SELECT * FROM archive_entries ORDER BY id").all(),
    meta: db.prepare("SELECT * FROM archive_meta").all(),
    versions: db.prepare("SELECT * FROM track_versions ORDER BY id").all(),
    objects: db.prepare("SELECT * FROM kml_objects ORDER BY sha256").all(),
  }));
}
it("reuses the preview worker pool for before and after geometry and shuts it down with the store", async () => {
  const f = await fixture();
  const previews = new EditPreviews(":memory:");
  const run = vi.spyOn(XmlWorkers.prototype, "run");
  try {
    const p = await previews.create(f.file, randomUUID(), f.split());
    const before = await previews.geometry(
      f.file,
      p.preview_id,
      0,
      undefined,
      true,
    );
    const after = await previews.geometry(f.file, p.preview_id, 0);
    expect(before.segments).toHaveLength(2);
    expect(after.segments).toHaveLength(3);
    expect(run.mock.calls.map(([, op]) => op.kind)).toEqual([
      "segment-edit",
      "tracks",
      "tracks",
    ]);
    expect(new Set(run.mock.contexts).size).toBe(1);
  } finally {
    await previews.close();
    const pool = run.mock.contexts[0];
    run.mockRestore();
    if (pool instanceof XmlWorkers)
      await expect(pool.run(raw, { kind: "inspect" })).rejects.toMatchObject({
        code: "CANCELLED",
      });
  }
});
it("persists a read-only preview, reopens it, publishes stable segments and keeps raw history", async () => {
  const f = await fixture(),
    before = snap(f.file),
    p = await f.previews.create(f.file, randomUUID(), f.split());
  expect(snap(f.file)).toEqual(before);
  expect(p.outputs[0]!.segments).toHaveLength(3);
  const reopened = new EditPreviews(f.state);
  try {
    expect(reopened.get(f.file, p.preview_id)).toEqual(p);
    expect(
      (await reopened.geometry(f.file, p.preview_id, 0)).segments,
    ).toHaveLength(3);
    const result = reopened.apply(f.file, apply(p));
    expect(result.entries[0]!.entry_id).toBe(f.id);
    expect(trackDetail(f.file, f.id).segments.map((s) => s.segment_id)).toEqual(
      p.outputs[0]!.segments.map((s) => s.segment_id),
    );
    expect(trackHistory(f.file, f.id).versions).toHaveLength(2);
    expect(
      Buffer.from(
        downloadBytes(f.file, {
          entry_id: f.id,
          version_id: f.detail.entry.version_id,
        }).bytes,
      ),
    ).toEqual(raw);
    expect(reopened.apply(f.file, apply(p))).toEqual(result);
  } finally {
    await reopened.close();
  }
});
it.each(["manifest", "blob", "hash"])(
  "rejects tampered %s before writing archive",
  async (what) => {
    const f = await fixture(),
      p = await f.previews.create(f.file, randomUUID(), f.split()),
      before = snap(f.file),
      db = new Database(f.state),
      input = apply(p);
    if (what === "manifest")
      db.prepare(
        "UPDATE edit_previews SET manifest=json_set(manifest,'$.outputs[0].path','bad.kml') WHERE id=?",
      ).run(p.preview_id);
    else if (what === "blob")
      db.prepare(
        "UPDATE edit_preview_objects SET raw=X'00' WHERE preview_id=?",
      ).run(p.preview_id);
    else input.preview_sha256 = "0".repeat(64);
    db.close();
    expect(() => f.previews.apply(f.file, input)).toThrow(/校验/);
    expect(snap(f.file)).toEqual(before);
  },
);
it("reuses a matching preview ID but never replaces another request or revives an expired preview", async () => {
  const f = await fixture();
  const id = randomUUID();
  const original = await f.previews.create(f.file, id, f.split());
  await expect(f.previews.create(f.file, id, f.split())).resolves.toEqual(
    original,
  );
  await expect(
    f.previews.create(f.file, id, f.request({ kind: "fill_altitude" })),
  ).rejects.toMatchObject({ reason: "IDEMPOTENCY_CONFLICT", status: 409 });
  expect(f.previews.get(f.file, id)).toEqual(original);
  f.expire();
  await expect(f.previews.create(f.file, id, f.split())).rejects.toMatchObject({
    reason: "PREVIEW_EXPIRED",
    status: 410,
  });
});
it("rolls back the manifest and expiry cleanup if storing an edit artifact fails", async () => {
  const f = await fixture();
  const old = await f.previews.create(f.file, randomUUID(), f.split());
  const before = snap(f.file);
  f.expire();
  const db = new Database(f.state);
  const id = randomUUID();
  try {
    db.exec(`CREATE TRIGGER fail_blob BEFORE INSERT ON edit_preview_objects
      BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END`);
    await expect(f.previews.create(f.file, id, f.split())).rejects.toThrow(
      "fixture write failed",
    );
    expect(db.prepare("SELECT id FROM edit_previews").all()).toEqual([
      { id: old.preview_id },
    ]);
    expect(
      db.prepare("SELECT preview_id FROM edit_preview_objects").all(),
    ).toEqual([{ preview_id: old.preview_id }]);
    db.exec("DROP TRIGGER fail_blob");
    await f.previews.create(f.file, id, f.split());
    expect(db.prepare("SELECT id FROM edit_previews").all()).toEqual([{ id }]);
    expect(
      db.prepare("SELECT preview_id FROM edit_preview_objects").all(),
    ).toEqual([{ preview_id: id }]);
    expect(snap(f.file)).toEqual(before);
  } finally {
    db.close();
  }
});
it("rejects expired unapplied previews but replays committed receipts after expiry and cleanup", async () => {
  const f = await fixture(),
    p = await f.previews.create(f.file, randomUUID(), f.split()),
    unused = await f.previews.create(f.file, randomUUID(), f.split());
  const result = f.previews.apply(f.file, apply(p));
  f.expire();
  expect(() => f.previews.apply(f.file, apply(unused))).toThrow("过期");
  const db = new Database(f.state);
  db.exec("DELETE FROM edit_preview_objects;DELETE FROM edit_previews");
  db.close();
  expect(f.previews.apply(f.file, apply(p))).toEqual(result);
  expect(() =>
    f.previews.apply(f.file, { ...apply(p), preview_sha256: "0".repeat(64) }),
  ).toThrow("不同");
});
it("ignores unrelated revisions but rejects stale presentation generations even with identical raw bytes", async () => {
  const f = await fixture(),
    p = await f.previews.create(f.file, randomUUID(), f.split());
  transaction(f.file, true, (db) =>
    addEntry(db, "Default/unrelated.kml", raw, "Default"),
  );
  const settings = structuredClone(f.detail.settings);
  settings.ignored = [settings.order[0]!];
  const presentation = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({ kind: "presentation", settings }),
  );
  f.previews.apply(f.file, apply(presentation));
  expect(trackHistory(f.file, f.id).versions).toHaveLength(1);
  const timeline = trackTimeline(f.file, f.id);
  expect(timeline.events).toHaveLength(2);
  expect(timeline.events[0]).toMatchObject({
    kind: "presentation",
    title: "调整显示",
    current: true,
  });
  expect(timeline.events[1]!.current).toBe(false);
  expect(timeline.events[0]!.after.version_id).toBe(
    timeline.events[1]!.after.version_id,
  );
  expect(timeline.events[0]!.after.presentation_id).not.toBe(
    timeline.events[1]!.after.presentation_id,
  );

  expect(() => f.previews.apply(f.file, apply(p))).toThrow(/已变化|changed/);
  const d = trackDetail(f.file, f.id),
    next = EditRequestSchema.parse({ ...f.split(), target: ref(d.entry) });
  const valid = await f.previews.create(f.file, randomUUID(), next);
  transaction(f.file, true, (db) =>
    addEntry(db, "Default/another.kml", raw, "Default"),
  );
  expect(f.previews.apply(f.file, apply(valid)).entries).toHaveLength(1);
});
it("splits independent journeys atomically, restores their whole group and prevents duplicated active history", async () => {
  const f = await fixture(),
    outputs = f.detail.segments.map((s, i) => ({
      path: `Train/2026-10-01 new${i}.kml`,
      category: "Train" as const,
      segment_ids: [s.segment_id],
    }));
  const hashes = vi.spyOn(durable, "digest");
  cleanup.push(() => hashes.mockRestore());
  const p = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({ kind: "split_journey", outputs }),
  );
  for (const output of p.outputs)
    expect(
      hashes.mock.results.filter((r) => r.value === output.sha256),
    ).toHaveLength(1);
  const result = f.previews.apply(f.file, apply(p));
  expect(result.entries.map((e) => e.state)).toEqual([
    "superseded",
    "active",
    "active",
  ]);
  expect(new ArchiveWriter().status(f.file).entries).toBe(2);
  for (const entry of result.entries) {
    expect(trackTimeline(f.file, entry.entry_id).events[0]).toMatchObject({
      id: result.operation_id,
      kind: "split_journey",
      current: true,
    });
  }

  await expect(
    f.previews.create(
      f.file,
      randomUUID(),
      EditRequestSchema.parse({
        ...f.request({
          kind: "restore_version",
          version_id: f.detail.entry.version_id,
          presentation_id: f.detail.entry.presentation_id,
        }),
        target: ref(result.entries[0]!),
      }),
    ),
  ).rejects.toThrow("撤销原操作组");
  const restore = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({
      kind: "restore_group",
      operation_id: result.operation_id,
      expected: result.entries.map(ref),
    }),
  );
  const undone = f.previews.apply(f.file, apply(restore));
  expect(undone.entries.find((e) => e.entry_id === f.id)!.state).toBe("active");
  expect(
    undone.entries
      .filter((e) => e.entry_id !== f.id)
      .every((e) => e.state === "source_only"),
  ).toBe(true);
  expect(new ArchiveWriter().status(f.file).entries).toBe(1);
  expect(f.previews.apply(f.file, apply(restore))).toEqual(undone);
});
it("rejects incomplete journey partitions and handles a path conflict arising after preview without partial outputs", async () => {
  const f = await fixture(),
    outputs = f.detail.segments.map((s, i) => ({
      path: `n${i}.kml`,
      category: null,
      segment_ids: [s.segment_id],
    }));
  await expect(
    f.previews.create(
      f.file,
      randomUUID(),
      f.request({ kind: "split_journey", outputs: [outputs[0]!, outputs[0]!] }),
    ),
  ).rejects.toThrow("只能分配");
  await expect(
    f.previews.create(
      f.file,
      randomUUID(),
      f.request({
        kind: "split_journey",
        outputs: [
          { ...outputs[0]!, path: "2025-02-29 新行程.kml" },
          ...outputs.slice(1),
        ],
      }),
    ),
  ).rejects.toThrow("日期无效");
  const p = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({ kind: "split_journey", outputs }),
  );
  transaction(f.file, true, (db) => addEntry(db, "n1.kml", raw, null));
  const before = snap(f.file);
  expect(() => f.previews.apply(f.file, apply(p))).toThrow();
  expect(snap(f.file)).toEqual(before);
});
it("requires a new preview for journey splits prepared before sample ownership was checked", async () => {
  const f = await fixture();
  const outputs = f.detail.segments.map((s) => ({
    path: s.segment_id + ".kml",
    category: null,
    segment_ids: [s.segment_id],
  }));
  const preview = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({ kind: "split_journey", outputs }),
  );
  const db = new Database(f.state);
  try {
    const { manifest } = db
      .prepare(
        "SELECT json_set(manifest,'$.publish.algorithm_version','split-journey-v1') manifest FROM edit_previews WHERE id=?",
      )
      .get(preview.preview_id) as { manifest: string };
    preview.preview_sha256 = hashJson(JSON.parse(manifest));
    db.prepare("UPDATE edit_previews SET manifest=?,sha256=? WHERE id=?").run(
      manifest,
      preview.preview_sha256,
      preview.preview_id,
    );
  } finally {
    db.close();
  }
  const before = snap(f.file);
  expect(() => f.previews.apply(f.file, apply(preview))).toThrow("请重新预览");
  expect(snap(f.file)).toEqual(before);
});
it("restores a fixed historical version with its original IDs and settings while retaining later versions", async () => {
  const f = await fixture(),
    p = await f.previews.create(f.file, randomUUID(), f.split());
  f.previews.apply(f.file, apply(p));
  const current = trackDetail(f.file, f.id),
    request = EditRequestSchema.parse({
      ...f.request({
        kind: "restore_version",
        version_id: f.detail.entry.version_id,
        presentation_id: f.detail.entry.presentation_id,
      }),
      target: ref(current.entry),
    });
  const preview = await f.previews.create(f.file, randomUUID(), request);
  f.previews.apply(f.file, apply(preview));
  expect(trackHistory(f.file, f.id).versions).toHaveLength(3);
  const after = trackDetail(f.file, f.id);
  expect(after.entry.sha256).toBe(f.detail.entry.sha256);
  expect(after.settings).toEqual(f.detail.settings);
  expect(after.segments).toEqual(f.detail.segments);
});
it("group restore detects later edits to any member at apply time", async () => {
  const f = await fixture(),
    p = await f.previews.create(f.file, randomUUID(), f.split()),
    result = f.previews.apply(f.file, apply(p));
  const undo = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({
      kind: "restore_group",
      operation_id: result.operation_id,
      expected: result.entries.map(ref),
    }),
  );
  const d = trackDetail(f.file, f.id);
  f.version.publish({
    archive_id: d.archive_id,
    request_key: "later",
    kind: "presentation",
    algorithm_version: "test",
    params: {},
    inputs: [ref(d.entry)],
    outputs: [
      {
        kind: "presentation",
        entry_id: f.id,
        settings: { ...d.settings, ignored: [...d.settings.order] },
      },
    ],
  });
  const before = snap(f.file);
  expect(() => f.previews.apply(f.file, apply(undo))).toThrow(/已变化|changed/);
  expect(snap(f.file)).toEqual(before);
});
it("cancellation before commit does not change the archive", async () => {
  const f = await fixture(),
    p = await f.previews.create(f.file, randomUUID(), f.split()),
    before = snap(f.file),
    controller = new AbortController();
  controller.abort();
  expect(() => f.previews.apply(f.file, apply(p), controller.signal)).toThrow(
    "取消",
  );
  expect(snap(f.file)).toEqual(before);
});
it("task queue forbids apply-as-preview and committed results survive late cancellation", async () => {
  const f = await fixture(),
    store = new SqliteTasks(f.state);
  const runner: WorkRunner = {
    normalize: async (r) => r,
    fingerprint: async () => {
      throw new Error("must not fingerprint edits");
    },
    run: async () => {
      const running = store.list().find((t) => t.status === "running")!;
      store.cancel(running.id, running.revision);
      return {
        output: { paths: [], committed: true, data: { operation_id: "saved" } },
      };
    },
  };
  const queue = new TaskQueue(store, runner);
  cleanup.push(() => queue.close());
  const p = await f.previews.create(f.file, randomUUID(), f.split());
  await expect(
    queue.preview(
      WorkRequestSchema.parse({
        operation: "track:apply",
        options: { trackApply: apply(p) },
      }),
    ),
  ).rejects.toThrow("不能作为预览");
  const task = await queue.applyEdit(apply(p));
  await until(
    () => store.read(task.id)!,
    (t) => t.status !== "running" && t.status !== "queued",
  );
  expect(store.read(task.id)!.status).toBe("succeeded");
});
it("renews the task lease while the edit worker waits for the archive writer and publishes once", async () => {
  const f = await fixture();
  const preview = await f.previews.create(f.file, randomUUID(), f.split());
  const start = Date.now();
  let now = start;
  const store = new SqliteTasks(f.state, () => now);
  const runner = new BusinessRunner(
    new WorkFiles(path.join(f.dir, "web"), [f.dir]),
    { load: async () => DEFAULTS },
    undefined,
    f.file,
    f.previews,
  );
  const queue = new TaskQueue(store, runner);
  cleanup.push(() => queue.close());
  const blocker = new Database(f.file);
  let id: string;
  try {
    blocker.exec("BEGIN IMMEDIATE");
    id = (await queue.applyEdit(apply(preview))).id;
    // Advance the task clock across the original lease in steps serviced by real heartbeats.
    for (let i = 0; i < 4; i++) {
      now += 4000;
      await until(
        () => store.read(id!)!,
        (task) => task.lease >= now + 15000,
      );
    }
    expect(store.read(id)!.status).toBe("running");
    expect(store.recover()).toBe(0);
  } finally {
    blocker.close();
  }
  const done = await until(
    () => store.read(id)!,
    (task) => task.status !== "running",
  );
  expect(done).toMatchObject({
    status: "succeeded",
    output: { committed: true },
  });
  expect(f.version.history(f.id)).toHaveLength(2);
});

it("returns a committed edit receipt after cancellation races the worker reply and preserves conflict reasons", async () => {
  const f = await fixture(),
    p = await f.previews.create(f.file, randomUUID(), f.split()),
    input = apply(p);
  const store = new SqliteTasks(f.state);
  const runner = new BusinessRunner(
    new WorkFiles(path.join(f.dir, "web"), [f.dir]),
    { load: async () => DEFAULTS },
    undefined,
    f.file,
    f.previews,
  );
  const queue = new TaskQueue(store, runner);
  cleanup.push(() => queue.close());
  const send = ArchiveClient.prototype.applyEdit;
  const spy = vi
    .spyOn(ArchiveClient.prototype, "applyEdit")
    .mockImplementationOnce(async function (
      this: ArchiveClient,
      file,
      edit,
      signal,
    ) {
      await send.call(this, file, edit, signal);
      const task = store.read(edit.lease.id)!;
      store.cancel(task.id, task.revision);
      throw new AppError("CANCELLED", "操作已取消");
    });
  try {
    const applied = await queue.applyEdit(input);
    expect(
      await until(
        () => store.read(applied.id)!,
        (t) => t.status !== "running",
      ),
    ).toMatchObject({
      status: "succeeded",
      cancelRequested: true,
      output: { committed: true },
    });
    const conflicting = await queue.applyEdit({
      ...input,
      preview_sha256: "0".repeat(64),
    });
    expect(
      await until(
        () => store.read(conflicting.id)!,
        (t) => t.status !== "running",
      ),
    ).toMatchObject({
      status: "failed",
      error: { reason: "IDEMPOTENCY_CONFLICT" },
    });
    expect(f.version.history(f.id)).toHaveLength(2);
  } finally {
    spy.mockRestore();
  }
});
it("recovers the original edit task after the queue process dies between archive commit and task finish", async () => {
  const f = await fixture();
  const p = await f.previews.create(f.file, randomUUID(), f.split());
  const input = apply(p);
  const request = WorkRequestSchema.parse({
    operation: "track:apply",
    archive: f.file,
    options: { trackApply: input },
  });
  const original = new SqliteTasks(f.state);
  const task = original.enqueue(request, undefined, true);
  original.close();
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import path from "node:path";
    import { SqliteTasks } from "./dist/node/infrastructure/task-store.js";
    import { TaskQueue } from "./dist/node/infrastructure/task-queue.js";
    import { BusinessRunner } from "./dist/node/infrastructure/work-runner.js";
    import { WorkFiles } from "./dist/node/infrastructure/work-files.js";
    import { EditPreviews } from "./dist/node/infrastructure/archive/edit-previews.js";
    const [state, archive] = process.argv.slice(1);
    const store = new SqliteTasks(state);
    store.finish = (_id, _owner, _status, values) => {
      if (values.output?.committed) process.kill(process.pid, "SIGKILL");
      throw Error(JSON.stringify(values));
    };
    new TaskQueue(store, new BusinessRunner(new WorkFiles(path.join(path.dirname(state),"web"), [path.dirname(archive)]), {load:async()=>({})}, undefined, archive, new EditPreviews(state))).start();
  `,
      f.state,
      f.file,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  expect(child.signal, child.stderr).toBe("SIGKILL");
  let now = Date.now() + 16000;
  const restarted = new SqliteTasks(f.state, () => now);
  cleanup.push(() => restarted.close());
  const receipt = readTransaction(
    f.file,
    (db) =>
      db
        .prepare("SELECT result_json FROM track_operations WHERE request_key=?")
        .get(input.request_key) as { result_json: string },
  );
  const result = JSON.parse(receipt.result_json);
  expect(f.version.history(f.id)).toHaveLength(2);
  expect(restarted.read(task.id)!.status).toBe("running");
  // Recovery only needs the archive receipt, even after preview cleanup.
  restarted.db
    .prepare("DELETE FROM edit_previews WHERE id=?")
    .run(p.preview_id);
  expect(restarted.recover()).toBe(1);
  expect(restarted.read(task.id)).toMatchObject({
    status: "succeeded",
    output: { paths: [], committed: true, data: result },
  });
  expect(restarted.recover()).toBe(0);
  expect(f.version.history(f.id)).toHaveLength(2);
  const conflicting = restarted.enqueue(
    {
      ...request,
      options: { trackApply: { ...input, preview_sha256: "0".repeat(64) } },
    },
    undefined,
    true,
  );
  restarted.claim("other");
  now += 16000;
  expect(restarted.recover()).toBe(1);
  expect(restarted.read(conflicting.id)).toMatchObject({
    status: "failed",
    error: { reason: "IDEMPOTENCY_CONFLICT" },
  });
});

it("waits for competing archive writes before recovering an uncommitted edit and fences the old worker", async () => {
  const f = await fixture(),
    p = await f.previews.create(f.file, randomUUID(), f.split()),
    input = apply(p);
  let now = Date.now();
  const store = new SqliteTasks(f.state, () => now);
  cleanup.push(() => store.close());
  const task = store.enqueue(
    WorkRequestSchema.parse({
      operation: "track:apply",
      archive: f.file,
      options: { trackApply: input },
    }),
    undefined,
    true,
  );
  store.claim("expired");
  now += 16000;
  const blocker = new Database(f.file);
  try {
    blocker.exec("BEGIN IMMEDIATE");
    expect(store.recover()).toBe(0);
    expect(store.read(task.id)!.status).toBe("running");
  } finally {
    blocker.close();
  }
  expect(store.recover()).toBe(1);
  expect(store.read(task.id)!.status).toBe("interrupted");
  const client = new ArchiveClient();
  try {
    await expect(
      client.applyEdit(
        f.file,
        { stateFile: f.state, input, lease: { id: task.id, owner: "expired" } },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  } finally {
    await client.close();
  }
  expect(f.version.history(f.id)).toHaveLength(1);
});
async function until<T>(
  read: () => T | Promise<T>,
  done: (t: T) => boolean,
): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const t = await read();
    if (done(t)) return t;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("task timeout");
}
it("CLI uses the same persisted preview and idempotent apply; dry runs leave both databases untouched", async () => {
  const f = await fixture(),
    config = path.join(f.dir, "config.json"),
    input = path.join(f.dir, "request.json");
  writeFileSync(config, JSON.stringify({ ...DEFAULTS, archive_path: f.dir }));
  writeFileSync(input, JSON.stringify(f.split()));
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ["dist/node/cli/main.js", ...args, "--config", config],
      { encoding: "utf8", timeout: 15000 },
    );
  const before = snap(f.file),
    dry = run("track", "preview", input, "--dry-run");
  expect(dry.status, dry.stderr).toBe(0);
  expect(JSON.parse(dry.stdout).persisted).toBe(false);
  expect(snap(f.file)).toEqual(before);
  const plan = run("track", "preview", input, "--state-dir", f.dir);
  expect(plan.status, plan.stderr).toBe(0);
  const p = JSON.parse(plan.stdout) as EditPreview;
  const applied = run(
    "track",
    "apply",
    p.preview_id,
    "--sha",
    p.preview_sha256,
    "--state-dir",
    f.dir,
  );
  expect(applied.status, applied.stderr).toBe(0);
  const retry = run(
    "track",
    "apply",
    p.preview_id,
    "--sha",
    p.preview_sha256,
    "--state-dir",
    f.dir,
  );
  expect(retry.status, retry.stderr).toBe(0);
  expect(JSON.parse(retry.stdout)).toEqual(JSON.parse(applied.stdout));
  expect(
    JSON.parse(run("track", "history", f.id).stdout).versions,
  ).toHaveLength(2);
  expect(readFileSync(input, "utf8")).toBe(JSON.stringify(f.split()));
}, 30000);
it("CLI exports the first historical presentation unless a snapshot is specified", async () => {
  const f = await fixture();
  const config = path.join(f.dir, "config.json");
  writeFileSync(config, JSON.stringify({ ...DEFAULTS, archive_path: f.dir }));
  const settings = structuredClone(f.detail.settings);
  settings.ignored = [settings.order[1]!];
  const presentation = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({ kind: "presentation", settings }),
  );
  f.previews.apply(f.file, apply(presentation));
  const updated = trackDetail(f.file, f.id).entry;
  const split = await f.previews.create(f.file, randomUUID(), {
    ...f.split(),
    target: ref(updated),
  });
  f.previews.apply(f.file, apply(split));
  const version = f.detail.entry.version_id;
  expect(trackDetail(f.file, f.id).entry.version_id).not.toBe(version);
  const before = snap(f.file);
  const run = (command: string, ...flags: string[]) => {
    const output = path.join(f.dir, command + ".kml");
    const result = spawnSync(
      process.execPath,
      [
        "dist/node/cli/main.js",
        "track",
        command,
        f.id,
        "--config",
        config,
        "--version",
        version,
        "--output",
        output,
        ...flags,
      ],
      { encoding: "utf8", timeout: 15000 },
    );
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(output, "utf8");
  };
  expect(run("export")).toContain("120.05");
  const explicit = run(
    "export-display",
    "--presentation",
    updated.presentation_id,
  );
  expect(explicit).toContain("120.03");
  expect(explicit).not.toContain("120.05");
  expect(snap(f.file)).toEqual(before);
}, 30000);
it("CLI rejects composition requests and previously prepared composition previews", async () => {
  const f = await fixture();
  const operation = {
    kind: "compose",
    segments: f.detail.segments
      .map(({ segment_id }) => ({
        segment_id,
        version_id: f.detail.entry.version_id,
      }))
      .reverse(),
  };
  const request = { ...f.split(), operation };
  const input = path.join(f.dir, "compose.json");
  writeFileSync(input, JSON.stringify(request));
  const preview = await f.previews.create(f.file, randomUUID(), f.split());
  const state = new Database(f.state);
  try {
    const row = state
      .prepare("SELECT manifest FROM edit_previews WHERE id=?")
      .get(preview.preview_id) as { manifest: string };
    const manifest = { ...JSON.parse(row.manifest), operation, request };
    preview.preview_sha256 = hashJson(manifest);
    state
      .prepare("UPDATE edit_previews SET manifest=?,sha256=? WHERE id=?")
      .run(
        JSON.stringify(manifest),
        preview.preview_sha256,
        preview.preview_id,
      );
  } finally {
    state.close();
  }
  const before = snap(f.file);
  for (const args of [
    ["preview", input],
    ["apply", preview.preview_id, "--sha", preview.preview_sha256],
    ["apply", preview.preview_id, "--sha", preview.preview_sha256, "--dry-run"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        "dist/node/cli/main.js",
        "track",
        ...args,
        "--archive",
        f.file,
        "--state-dir",
        f.dir,
        "--config",
        path.join(f.dir, "config.json"),
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("不支持组合已有片段");
  }
  const stateDir = path.join(f.dir, "legacy-web");
  mkdirSync(stateDir);
  const sourceState = new Database(f.state);
  try {
    await sourceState.backup(path.join(stateDir, "tasks.sqlite3"));
  } finally {
    sourceState.close();
  }
  const app = await createApp({
    configStore: { load: async () => ({ ...DEFAULTS, archive_path: f.file }) },
    token: "legacy",
    work: { archive: f.file, stateDir, roots: [f.dir] },
  });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const headers = {
      "x-tracktool-token": "legacy",
      "Content-Type": "application/json",
    };
    const submitted = await fetch(
      `${origin}/api/tracks/edit-previews/${preview.preview_id}/apply`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(apply(preview)),
      },
    );
    expect(submitted.status).toBe(202);
    const { task_id } = (await submitted.json()) as { task_id: string };
    const task = await until(
      async () =>
        (await (
          await fetch(`${origin}/api/work/tasks/${task_id}`, { headers })
        ).json()) as WorkTask,
      (t) => t.status === "failed" || t.status === "succeeded",
    );
    expect(task.status).toBe("failed");
    expect(task.error?.message).toContain("不支持组合已有片段");
  } finally {
    await app.close();
  }
  expect(snap(f.file)).toEqual(before);
});
it.each([
  {
    method: "SeqScan",
    points: [0, 0, 0, 0, 0.001, 0.001, 0],
    speeds: "",
    start: 4,
  },
  {
    method: "recorded speed",
    points: [-0.0003, 0, 0, 0.001, 0.001, 0, 0, 0.0003],
    speeds: "1,4;1,4;0,10;0,8;0,9;0,7;1,4;1,4;",
    start: 2,
  },
])(
  "returns $method ranges through the XML worker without editing the archive",
  async ({ points, speeds, start }) => {
    const extension = speeds
      ? `<ExtendedData><Data name="GxTrackExtendedData"><value>${speeds}</value></Data></ExtendedData>`
      : "";
    const f = await fixture(
      Buffer.from(
        `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Placemark><gx:Track>${points.map((_, i) => `<when>2026-01-01T00:0${i}:00Z</when>`).join("")}${points.map((x) => `<gx:coord>${x} 0 0</gx:coord>`).join("")}${extension}</gx:Track></Placemark></kml>`,
      ),
    );
    const before = snap(f.file);
    const app = await createApp({
      configStore: { load: async () => ({ ...DEFAULTS, archive_path: f.dir }) },
      token: "test",
      access: { publicOrigin: "https://tracktool.test" },
      work: {
        archive: f.dir,
        stateDir: path.join(f.dir, "web"),
        roots: [f.dir],
      },
    });
    cleanup.push(() => app.close());
    const detect = (options?: object) =>
      app.inject({
        method: "POST",
        url: "/api/tracks/detect",
        headers: { host: "tracktool.test", "x-tracktool-token": "test" },
        payload: {
          archive_id: f.detail.archive_id,
          target: ref(f.detail.entry),
          segment_id: f.detail.segments[0]!.segment_id,
          kind: "drift",
          options,
        },
      });
    expect((await detect()).json()).toEqual({ ranges: [{ start, end: 6 }] });
    expect((await detect({ radiusMeters: 150 })).json()).toEqual({
      ranges: [],
    });
    expect((await detect({ jumpMeters: 100 })).statusCode).toBe(400);
    expect((await detect({ minPoints: 1 })).statusCode).toBe(400);
    expect(snap(f.file)).toEqual(before);
  },
);
it("HTTP edits use the fixed archive, survive restart, expose history and reject unknown operations", async () => {
  const f = await fixture();
  let app = await createApp({
    configStore: { load: async () => ({ ...DEFAULTS, archive_path: f.dir }) },
    token: "test",
    work: { archive: f.dir, stateDir: path.join(f.dir, "web"), roots: [f.dir] },
  });
  cleanup.push(() => app.close());
  async function start() {
    await app.listen({ host: "127.0.0.1", port: 0 });
    return `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  }
  let base = await start();
  async function call(route: string, body?: unknown) {
    return fetch(base + route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "x-tracktool-token": "test",
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  expect((await call("/api/tracks")).status).toBe(200);
  const detect = {
    kind: "gaps",
    archive_id: f.detail.archive_id,
    target: ref(f.detail.entry),
    segment_id: f.detail.segments[0]!.segment_id,
  };
  for (const invalid of [
    { archive_id: randomUUID() },
    { segment_id: randomUUID() },
  ]) {
    expect(
      (await call("/api/tracks/detect", { ...detect, ...invalid })).status,
    ).toBe(400);
  }
  const compose = {
    ...f.split(),
    operation: {
      kind: "compose",
      segments: [
        {
          version_id: f.detail.entry.version_id,
          segment_id: f.detail.segments[0]!.segment_id,
        },
      ],
    },
  };
  expect((await call("/api/tracks/edit-previews", compose)).status).toBe(400);
  expect(
    (
      await call("/api/work/preview", {
        operation: "track:preview",
        options: { trackPreview: { id: randomUUID(), request: compose } },
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call("/api/tracks/edit-previews", {
        ...f.split(),
        archive: "/tmp/untrusted.sqlite3",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call("/api/work/preview", {
        operation: "unknown:operation",
        inputs: [],
        options: {},
      })
    ).status,
  ).toBe(400);
  const response = await call("/api/tracks/edit-previews", f.split());
  expect(response.status).toBe(202);
  const created = (await response.json()) as {
    task_id: string;
    preview_id: string;
  };
  const planned = await until(
    async () =>
      (await (
        await call(`/api/work/tasks/${created.task_id}`)
      ).json()) as WorkTask,
    (t) => !["queued", "running"].includes(t.status),
  );
  expect(planned.status, JSON.stringify(planned.error)).toBe("succeeded");
  await app.close();
  app = await createApp({
    configStore: { load: async () => ({ ...DEFAULTS, archive_path: f.dir }) },
    token: "test",
    work: { archive: f.dir, stateDir: path.join(f.dir, "web"), roots: [f.dir] },
  });
  base = await start();
  const p = (await (
    await call(`/api/tracks/edit-previews/${created.preview_id}`)
  ).json()) as EditPreview;
  const applied = (await (
    await call(`/api/tracks/edit-previews/${p.preview_id}/apply`, apply(p))
  ).json()) as { task_id: string };
  const done = await until(
    async () =>
      (await (
        await call(`/api/work/tasks/${applied.task_id}`)
      ).json()) as WorkTask,
    (t) => !["queued", "running"].includes(t.status),
  );
  expect(done.status, JSON.stringify(done.error)).toBe("succeeded");
  const stale = await call("/api/tracks/detect", detect);
  expect(stale.status).toBe(400);
  expect(await stale.text()).toContain("预览后轨迹已变化");
  expect((await call(`/api/tracks/${f.id}/sources`)).status).toBe(200);
  expect(
    (await call(`/api/tracks/${f.id}/versions/${f.detail.entry.version_id}`))
      .status,
  ).toBe(200);
  const original = await call(
    `/api/tracks/${f.id}/versions/${f.detail.entry.version_id}/raw`,
  );
  expect(Buffer.from(await original.arrayBuffer())).toEqual(raw);
  const result = done.output!.data as { operation_id: string };
  expect(operationDetail(f.file, result.operation_id).effects).toHaveLength(1);
}, 30000);

it.each(["set_tag", "fill_altitude"] as const)(
  "%s previews preserve segment settings, history and reject stale apply",
  async (kind) => {
    const f = await fixture();
    const request = f.request(
      kind === "set_tag" ? { kind, tag: "徒步" } : { kind },
    );
    const transformed = Buffer.from(
      kind === "set_tag"
        ? raw.toString().replace("<name>A</name>", "<name>徒步</name>")
        : raw.toString().replace("120,30 ", "120,30,42 "),
    );
    const before = snap(f.file);
    const p = await f.previews.create(
      f.file,
      randomUUID(),
      request,
      undefined,
      async () => transformed,
    );
    const stale = await f.previews.create(
      f.file,
      randomUUID(),
      request,
      undefined,
      async () => transformed,
    );
    expect(snap(f.file)).toEqual(before);
    if (kind === "fill_altitude") {
      expect(p.altitude).toEqual({ filled: 1, remaining: 5 });
      const altitude = await f.previews.altitude(f.file, p.preview_id, 0);
      expect(altitude.points).toHaveLength(6);
      expect(altitude.points[0]).toMatchObject({
        segment_ordinal: 0,
        index: 0,
        longitude: 120,
        latitude: 30,
        altitude: 42,
      });
      expect(
        altitude.points.filter((point) => point.altitude === null),
      ).toHaveLength(5);
      expect(altitude.segments).toEqual([
        {
          segment_id: f.detail.segments[0]!.segment_id,
          segment_ordinal: 0,
          points: 4,
          missing: 4,
          filled: 1,
          whole: true,
        },
        {
          segment_id: f.detail.segments[1]!.segment_id,
          segment_ordinal: 1,
          points: 2,
          missing: 2,
          filled: 0,
          whole: true,
        },
      ]);
    }
    expect(p.outputs[0]!.settings).toEqual(f.detail.settings);
    expect(p.outputs[0]!.segments.map((s) => s.segment_id)).toEqual(
      f.detail.segments.map((s) => s.segment_id),
    );
    const result = f.previews.apply(f.file, apply(p));
    expect(result.entries[0]!.entry_id).toBe(f.id);
    expect(
      Buffer.from(downloadBytes(f.file, { entry_id: f.id }).bytes),
    ).toEqual(transformed);
    expect(
      Buffer.from(
        downloadBytes(f.file, {
          entry_id: f.id,
          version_id: f.detail.entry.version_id,
        }).bytes,
      ),
    ).toEqual(raw);
    expect(trackHistory(f.file, f.id).versions).toHaveLength(2);
    expect(() => f.previews.apply(f.file, apply(stale))).toThrow();
    expect(f.previews.apply(f.file, apply(p))).toEqual(result);
  },
);

it("property transforms reject unexpected geometry changes without modifying the archive", async () => {
  const f = await fixture(),
    before = snap(f.file);
  await expect(
    f.previews.create(
      f.file,
      randomUUID(),
      f.request({ kind: "fill_altitude" }),
      undefined,
      async () => Buffer.from(raw.toString().replace("120.01,30 ", "")),
    ),
  ).rejects.toThrow("分段或点数");
  expect(snap(f.file)).toEqual(before);
});

it("direct HTTP download pins displayed content and creates neither tasks nor temporary files", async () => {
  const f = await fixture();
  const oldSha = f.detail.entry.sha256;
  const preview = await f.previews.create(f.file, randomUUID(), f.split());
  f.previews.apply(f.file, apply(preview));
  const currentSha = trackDetail(f.file, f.id).entry.sha256;
  expect(currentSha).not.toBe(oldSha);
  const app = await createApp({
    configStore: { load: async () => ({ ...DEFAULTS, archive_path: f.dir }) },
    token: "test",
    work: { archive: f.dir, stateDir: path.join(f.dir, "web"), roots: [f.dir] },
  });
  cleanup.push(() => app.close());
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const get = (url: string) =>
    fetch(base + url, { headers: { "x-tracktool-token": "test" } });
  const before = snap(f.file);
  const uploads = path.join(f.dir, "web", "uploads");
  const files = readdirSync(uploads, { recursive: true });
  const taskStore = new SqliteTasks(path.join(f.dir, "web", "tasks.sqlite3"));
  cleanup.push(() => taskStore.close());
  const tasks = taskStore.list();
  const old = await get(`/api/tracks/${f.id}/download?sha256=${oldSha}`);
  expect(old.status).toBe(200);
  expect(Buffer.from(await old.arrayBuffer())).toEqual(raw);
  expect(old.headers.get("content-type")).toContain(
    "application/vnd.google-earth.kml+xml",
  );
  expect(old.headers.get("content-disposition")).toContain("attachment;");
  const current = await get(
    `/api/tracks/${f.id}/download?sha256=${currentSha}`,
  );
  expect(current.status).toBe(200);
  expect(Buffer.from(await current.arrayBuffer())).toEqual(
    Buffer.from(downloadBytes(f.file, { entry_id: f.id }).bytes),
  );
  expect(
    (await get(`/api/tracks/${f.id}/download?sha256=${"f".repeat(64)}`)).status,
  ).toBe(400);
  expect((await get(`/api/tracks/${f.id}/download`)).status).toBe(400);
  expect(readdirSync(uploads, { recursive: true })).toEqual(files);
  expect(taskStore.list()).toEqual(tasks);
  expect(snap(f.file)).toEqual(before);
});

it("split journeys store their selected activity tags atomically", async () => {
  const f = await fixture(),
    xml = new XmlWorkers(1, 0);
  cleanup.push(() => xml.close());
  const outputs = f.detail.segments.map((segment, i) => ({
    path: `Default/result-${i}.kml`,
    category: "Default" as const,
    tag: i ? "驾车" : "徒步",
    segment_ids: [segment.segment_id],
  }));
  const before = snap(f.file);
  const preview = await f.previews.create(
    f.file,
    randomUUID(),
    f.request({ kind: "split_journey", outputs }),
    undefined,
    async (bytes, op) => {
      if (op.kind !== "set_tag") throw Error("unexpected operation");
      const result = await xml.run(bytes, {
        kind: "edit",
        operation: { kind: "set-tag", tag: op.tag, create: true },
      });
      return Buffer.from(result.edit!.outputs[0]!.xml);
    },
  );
  expect(snap(f.file)).toEqual(before);
  const result = f.previews.apply(f.file, apply(preview));
  for (const output of outputs) {
    const entry = result.entries.find((e) => e.path === output.path)!;
    expect(
      (
        await xml.run(
          downloadBytes(f.file, { entry_id: entry.entry_id }).bytes,
          { kind: "content" },
        )
      ).content!.tag,
    ).toBe(output.tag);
  }
});
