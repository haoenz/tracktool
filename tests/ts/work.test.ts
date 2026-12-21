import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import {
  copyFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { AppError } from "../../dist/node/domain/errors.js";
import { FileConfigStore } from "../../dist/node/infrastructure/config-store.js";
import { TaskQueue } from "../../dist/node/infrastructure/task-queue.js";
import { SqliteTasks } from "../../dist/node/infrastructure/task-store.js";
import { WorkFiles } from "../../dist/node/infrastructure/work-files.js";
import { ArchiveClient } from "../../dist/node/infrastructure/archive/client.js";
import { transaction } from "../../dist/node/infrastructure/archive/database.js";
import {
  archiveId,
  currentEntry,
  publishVersions,
} from "../../dist/node/infrastructure/archive/versions.js";
import {
  ArchiveWriter,
  addEntry,
} from "../../dist/node/infrastructure/archive/writer.js";
import { BusinessRunner } from "../../dist/node/infrastructure/work-runner.js";
import { XmlWorkers } from "../../dist/node/infrastructure/xml/client.js";
import { LocalKmlFiles } from "../../dist/node/infrastructure/kml-files.js";
import { createApp } from "../../dist/node/server/app.js";
import type { WorkRunner } from "../../dist/node/services/work-ports.js";
import { exportEncoding } from "../../dist/node/shared/export-format.js";
import type { CollectionSizes } from "../../dist/node/shared/collection-export.js";
import type { WorkRequest, WorkTask } from "../../dist/node/shared/work.js";
import {
  WorkRequestSchema,
  WorkTaskSchema,
} from "../../dist/node/shared/work.js";
const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function tmp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tracktool-m6-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function until<T>(
  get: () => Promise<T> | T,
  done: (value: T) => boolean,
  timeout = 10000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await get();
    if (done(value)) return value;
    await delay(30);
  }
  throw new Error("Timed out waiting for task");
}
const body = (operation = "archive:delete"): WorkRequest =>
  WorkRequestSchema.parse({ operation, inputs: [], options: {} });
function fake(overrides: Partial<WorkRunner> = {}): WorkRunner {
  return {
    normalize: async (r) => r,
    fingerprint: async () => "stable",
    run: async () => ({ output: { paths: [] } }),
    ...overrides,
  };
}
it("SQLite claims one writer across connections, compares revisions and appends events atomically", async () => {
  const d = await tmp(),
    a = new SqliteTasks(path.join(d, "tasks.sqlite3")),
    b = new SqliteTasks(path.join(d, "tasks.sqlite3"));
  cleanup.push(
    () => a.close(),
    () => b.close(),
  );
  const task = a.enqueue(body()),
    running = a.claim("one")!;
  expect(running.id).toBe(task.id);
  expect(b.claim("two")).toBeUndefined();
  a.change(
    task.id,
    (t) => {
      t.progress = { completed: 1, total: 2 };
    },
    [{ type: "log", level: "INFO", message: "first" }],
    "one",
  );
  expect(b.read(task.id)?.events).toHaveLength(1);
  expect(() =>
    b.change(
      task.id,
      () => {},
      [{ type: "log", level: "INFO", message: "stale" }],
      undefined,
      0,
    ),
  ).toThrow("变化");
  expect(a.read(task.id)?.events).toHaveLength(1);
  a.finish(task.id, "one", "succeeded", { output: { paths: [] } });
  expect(a.read(task.id)?.status).toBe("succeeded");
});
it("expired leases become interrupted, while queued work remains queued and live owners are not interrupted", async () => {
  const d = await tmp();
  let now = 10000;
  const a = new SqliteTasks(path.join(d, "tasks.sqlite3"), () => now);
  cleanup.push(() => a.close());
  const first = a.enqueue(body());
  a.claim("owner");
  const second = a.enqueue(body());
  expect(a.recover()).toBe(0);
  now += 16000;
  expect(a.recover()).toBe(1);
  expect(a.read(first.id)?.status).toBe("interrupted");
  expect(a.read(second.id)?.status).toBe("queued");
  expect(a.claim("new")?.id).toBe(second.id);
});
it("persists a committed import and exactly one geocoding task before another process claims either lane", async () => {
  const file = path.join(await tmp(), "tasks.sqlite3");
  const store = new SqliteTasks(file);
  const push = store.enqueue(body("archive:push"), undefined, true);
  store.claim("importer");
  const locations = { archiveId: "archive-one", entryIds: ["entry-one"] };
  store.finish(push.id, "importer", "succeeded", {
    output: { paths: [], committed: true },
    fillLocations: locations,
  });
  store.close();
  const reopened = new SqliteTasks(file),
    competitor = new SqliteTasks(file);
  cleanup.push(
    () => reopened.close(),
    () => competitor.close(),
  );
  const id = reopened.read(push.id)?.output?.locationTaskId;
  expect(reopened.claim("background", "locations")).toMatchObject({
    id,
    request: { options: { locations } },
  });
  expect(competitor.claim("second-background", "locations")).toBeUndefined();
  const next = reopened.enqueue(body("archive:status"));
  expect(competitor.claim("foreground")?.id).toBe(next.id);
  expect(reopened.claim("another-foreground")).toBeUndefined();
  const queue = new TaskQueue(reopened, fake());
  await expect(queue.preview(body("archive:fill-locations"))).rejects.toThrow(
    "由成功的入库任务创建",
  );
});
it("queue previews without writes, applies once, and rejects expired or changed plans", async () => {
  const d = await tmp();
  let fingerprint = "before",
    writes = 0;
  const queue = new TaskQueue(
    new SqliteTasks(path.join(d, "tasks.sqlite3")),
    fake({
      fingerprint: async () => fingerprint,
      run: async (_r, mode) => {
        if (mode === "apply") writes++;
        return { output: { paths: [] } };
      },
    }),
  );
  cleanup.push(() => queue.close());
  queue.start();
  const preview = await queue.preview(body());
  await until(
    () => queue.store.read(preview.id),
    (t) => t?.status === "succeeded",
  );
  expect(writes).toBe(0);
  fingerprint = "after";
  await expect(queue.apply(preview.id)).rejects.toThrow("变化");
  fingerprint = "before";
  const applied = await queue.apply(preview.id);
  await until(
    () => queue.store.read(applied.id),
    (t) => t?.status === "succeeded",
  );
  expect(writes).toBe(1);
  await expect(queue.apply(preview.id)).rejects.toThrow("已经");
  const next = await queue.retry(applied.id);
  await until(
    () => queue.store.read(next.id),
    (t) => t?.status === "succeeded",
  );
  queue.store.change(next.id, (t) => {
    t.expiresAt = "2000-01-01T00:00:00.000Z";
  });
  await expect(queue.apply(next.id)).rejects.toThrow("过期");
});
it("cancel handles queued and running work; a clean shutdown persists interruption without retrying writes", async () => {
  const d = await tmp(),
    file = path.join(d, "tasks.sqlite3");
  const runner = fake({
    run: async (_r, _m, signal) => {
      await delay(60000, undefined, { signal });
      return { output: { paths: [] } };
    },
  });
  const queue = new TaskQueue(new SqliteTasks(file), runner);
  queue.start();
  const first = await queue.preview(body());
  await until(
    () => queue.store.read(first.id),
    (t) => t?.status === "running",
  );
  const second = await queue.preview(body());
  queue.store.cancel(second.id, queue.store.read(second.id)!.revision);
  expect(queue.store.read(second.id)?.status).toBe("cancelled");
  queue.store.cancel(first.id, queue.store.read(first.id)!.revision);
  await until(
    () => queue.store.read(first.id),
    (t) => t?.status === "cancelled",
  );
  const third = await queue.preview(body());
  await until(
    () => queue.store.read(third.id),
    (t) => t?.status === "running",
  );
  await queue.close();
  const reopened = new SqliteTasks(file);
  cleanup.push(() => reopened.close());
  expect(reopened.read(third.id)?.status).toBe("interrupted");
});
it("a queued apply rechecks its fingerprint before calling any mutation", async () => {
  const d = await tmp();
  let signature = "a",
    hold = false,
    writes = 0;
  const runner = fake({
      fingerprint: async () => signature,
      run: async (_r, mode, signal) => {
        if (hold) await delay(200, undefined, { signal });
        if (mode === "apply") writes++;
        return { output: { paths: [] } };
      },
    }),
    queue = new TaskQueue(
      new SqliteTasks(path.join(d, "tasks.sqlite3")),
      runner,
    );
  cleanup.push(() => queue.close());
  queue.start();
  const preview = await queue.preview(body());
  await until(
    () => queue.store.read(preview.id),
    (t) => t?.status === "succeeded",
  );
  hold = true;
  await queue.preview(body());
  const apply = await queue.apply(preview.id);
  signature = "b";
  await until(
    () => queue.store.read(apply.id),
    (t) => t?.status === "failed",
  );
  expect(writes).toBe(0);
});
async function server(host = "127.0.0.1") {
  const dir = await tmp(),
    archive = path.join(dir, "archive");
  await mkdir(archive);
  await copyFile(
    "tests/ts/fixtures/maps/archive.sqlite3",
    path.join(archive, "archive.sqlite3"),
  );
  const config = path.join(dir, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      archive_path: archive,
      auto_fill_locations: false,
      google_api_key: "fixture-private-key",
    }),
  );
  const app = await createApp({
    configStore: new FileConfigStore({ path: config }),
    token: "work-test",
    work: { stateDir: path.join(dir, "state"), roots: [dir], archive },
  });
  const address = await app.listen({ host, port: 0 });
  cleanup.push(() => app.close());
  const call = async <T>(route: string, body?: unknown): Promise<T> => {
    const r = await fetch(address + route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "X-Tracktool-Token": "work-test",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await r.json()) as T & { error?: { message: string } };
    if (!r.ok) throw new Error(data.error?.message || String(r.status));
    if (
      route === "/api/work/preview" ||
      /^\/api\/work\/tasks\/[^/]+(?:\/(?:apply|retry|cancel))?$/.test(route)
    )
      WorkTaskSchema.parse(data);
    return data;
  };
  const settled = (id: string) =>
    until(
      () => call<WorkTask>("/api/work/tasks/" + id),
      (t) => !["queued", "running"].includes(t.status),
    );
  return { dir, archive, config, app, address, call, settled };
}
it.each(["type", "set-tag", "split", "prune", "merge", "fill-altitude"])(
  "HTTP rejects retired kml:%s tasks",
  async (name) => {
    const { call } = await server();
    await expect(
      call("/api/work/preview", { operation: "kml:" + name }),
    ).rejects.toThrow();
  },
);
it("retired task history remains readable and cannot be applied or retried", async () => {
  const { dir, call, settled } = await server();
  const plan = await call<WorkTask>("/api/work/preview", {
    operation: "archive:status",
  });
  await settled(plan.id);
  const db = new Database(path.join(dir, "state", "tasks.sqlite3"));
  try {
    db.prepare(
      "UPDATE tasks SET body=json_set(body,'$.request.operation','kml:set-tag','$.operation','kml:set-tag','$.request.options.tag','骑行') WHERE id=?",
    ).run(plan.id);
  } finally {
    db.close();
  }
  const saved = await call<WorkTask>(`/api/work/tasks/${plan.id}`);
  expect(saved.request.operation).toBe("kml:set-tag");
  for (const action of ["apply", "retry"])
    await expect(
      call(`/api/work/tasks/${plan.id}/${action}`, {}),
    ).rejects.toThrow();
});
it("HTTP archive init, push, backup, download and delete call the shared services and expose downloadable results", async () => {
  const { dir, call, settled } = await server(),
    archive = path.join(dir, "trips.sqlite3"),
    source = path.join(dir, "2026-10-01 轨迹.kml");
  await copyFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml", source);
  async function run(request: unknown) {
    const p = await call<WorkTask>("/api/work/preview", request);
    const preview = await settled(p.id);
    expect(preview.status, JSON.stringify(preview.error)).toBe("succeeded");
    const a = await call<WorkTask>(`/api/work/tasks/${p.id}/apply`, {});
    const value = await settled(a.id);
    expect(value.status, JSON.stringify(value.error)).toBe("succeeded");
    return value;
  }
  await run({ operation: "archive:init", archive });
  const pushed = await run({
    operation: "archive:push",
    archive,
    inputs: [source],
    options: { category: "Default", keep: true },
  });
  expect(pushed.output?.data).toMatchObject({
    import_items: [
      {
        category: "Default",
        member: "Default/2026-10/2026-10-01 轨迹.kml",
        entryId: expect.any(String),
      },
    ],
  });
  expect(
    (
      await call<{ entries: unknown[] }>("/api/archive", {
        path: archive,
      })
    ).entries,
  ).toHaveLength(1);
  const backup = await run({ operation: "archive:backup", archive });
  expect(backup.output?.temporary).toBe(true);
  expect(backup.output?.paths[0]).toMatch(
    /[/\\]state[/\\]exports[/\\][^/\\]+[/\\]Archive\.zip$/,
  );
  expect(existsSync(path.join(path.dirname(archive), "Archive.zip"))).toBe(
    false,
  );
  const downloaded = await run({
    operation: "archive:download",
    archive,
    options: { name: "2026-10-01 轨迹.kml" },
  });
  expect(await readFile(downloaded.output!.paths[0]!)).toEqual(
    await readFile(source),
  );
  const catalog = () =>
    call<{ entries: unknown[] }>("/api/archive", { path: archive });
  expect((await catalog()).entries).toHaveLength(1);
  const removed = await run({
    operation: "archive:delete",
    archive,
    options: { name: "2026-10-01 轨迹.kml" },
  });
  expect(removed.output?.paths).toEqual([]);
  expect((await catalog()).entries).toHaveLength(0);
  expect(await readFile(downloaded.output!.paths[0]!)).toEqual(
    await readFile(source),
  );
});
it.each([false, true])(
  "reports committed deletion after late cancellation, including a lost reply (%s)",
  async (lostReply) => {
    const { archive, call, settled } = await server();
    const catalog = async () =>
      (
        await call<{ entries: { id: string }[] }>("/api/archive", {
          path: archive,
        })
      ).entries;
    const before = await catalog();
    const target = before[0]!.id;
    const preview = await call<WorkTask>("/api/work/preview", {
      operation: "archive:delete",
      archive,
      options: { entryId: target },
    });
    expect((await settled(preview.id)).status).toBe("succeeded");
    const committed = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const execute = ArchiveClient.prototype.execute;
    const spy = vi
      .spyOn(ArchiveClient.prototype, "execute")
      .mockImplementation(async function (
        this: ArchiveClient,
        request,
        signal,
      ) {
        const result = await execute.call(this, request, signal);
        if (request.kind === "delete") {
          committed.resolve();
          await release.promise;
          if (lostReply) throw new AppError("CANCELLED", "操作已取消");
        }
        return result;
      });
    try {
      const task = await call<WorkTask>(
        `/api/work/tasks/${preview.id}/apply`,
        {},
      );
      await committed.promise;
      const current = await call<WorkTask>(`/api/work/tasks/${task.id}`);
      await call(`/api/work/tasks/${task.id}/cancel`, {
        revision: current.revision,
      });
      release.resolve();
      expect(await settled(task.id)).toMatchObject({
        status: "succeeded",
        output: { committed: true, data: { deletion: {} } },
      });
      expect((await catalog()).map((e) => e.id)).not.toContain(target);
    } finally {
      release.resolve();
      spy.mockRestore();
    }
  },
);
it.each([
  { operation: "archive:backup", options: {} },
  {
    operation: "archive:backup",
    options: { format: "zip-zstd", compression: "extreme" },
  },
  {
    operation: "archive:backup",
    options: { format: "tar-xz", compression: "normal" },
  },
  {
    operation: "archive:backup",
    options: { format: "tar-xz", compression: "store" },
  },
  { operation: "archive:rebuild", options: {} },
  {
    operation: "archive:rebuild",
    options: {
      collection: { singlePlacemark: false, categories: ["Default", "Flight"] },
    },
  },
  {
    operation: "archive:rebuild",
    options: { collection: { singlePlacemark: true, categories: ["Train"] } },
  },
] as const)(
  "HTTP $operation $options uses isolated downloads, acknowledges completion and preserves archive export metadata",
  async ({ operation, options }) => {
    const { dir, archive, address, call, settled } = await server();
    const database = new Database(path.join(archive, "archive.sqlite3"), {
      readonly: true,
    });
    cleanup.push(() => {
      database.close();
    });
    const meta = () =>
      database
        .prepare(
          "SELECT export_revision,export_target,views_revision FROM archive_meta",
        )
        .get();
    const receipts = () =>
      database.prepare("SELECT * FROM export_receipts ORDER BY target").all();
    const before = { meta: meta(), receipts: receipts() };
    const permanent = path.join(dir, "keep.zip");
    await writeFile(permanent, "permanent file");
    await expect(
      call("/api/work/preview", { operation, options, output: permanent }),
    ).rejects.toThrow("不接受服务端输出路径");
    const first = await call<WorkTask>("/api/work/preview", {
      operation,
      options,
    });
    expect((await settled(first.id)).status).toBe("succeeded");
    const second = await call<WorkTask>("/api/work/preview", {
      operation,
      options,
    });
    expect((await settled(second.id)).status).toBe("succeeded");
    expect(first.request.output).not.toBe(second.request.output);
    const applied = await call<WorkTask>(
      `/api/work/tasks/${first.id}/apply`,
      {},
    );
    const task = await settled(applied.id);
    expect(task.status, JSON.stringify(task.error)).toBe("succeeded");
    expect(task.output?.temporary).toBe(true);
    const paths = task.output!.paths;
    if (operation === "archive:backup") {
      expect(path.basename(paths[0]!)).toBe(exportEncoding(options).filename);
      expect(task.request.options).toMatchObject(options);
    }
    if (options.collection) {
      const expected = options.collection.singlePlacemark
        ? ["Train.SinglePlacemark.kml"]
        : ["Default.kml", "Flight.kml"];
      expect(paths.map((file) => path.basename(file))).toEqual(expected);
      expect((await readdir(task.request.output!)).sort()).toEqual(expected);
      expect((await settled(first.id)).output?.paths).toEqual(paths);
    } else expect(paths).toHaveLength(operation === "archive:backup" ? 1 : 6);
    const headers = { "X-Tracktool-Token": "work-test" };
    const url = (index: number) =>
      address + `/api/work/tasks/${task.id}/download?index=${index}`;
    // A disconnected or non-acknowledging client must not consume the result.
    const response = await fetch(url(0), { headers });
    await response.body!.cancel();
    expect(existsSync(paths[0]!)).toBe(true);
    expect(
      (await call<WorkTask>(`/api/work/tasks/${task.id}`)).downloadedFiles,
    ).toBeUndefined();
    for (const [index, file] of paths.entries()) {
      const bytes = await readFile(file);
      const download = await fetch(url(index), { headers });
      expect(download.status).toBe(200);
      expect(download.headers.get("cache-control")).toBe("no-store");
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
      await call(`/api/work/tasks/${task.id}/download-complete`, { index });
      await until(
        () => existsSync(file),
        (present) => !present,
      );
      await call(`/api/work/tasks/${task.id}/download-complete`, { index });
      const gone = await fetch(url(index), { headers });
      expect(gone.status).toBe(400);
      expect(await gone.text()).toContain("重新导出");
      expect(paths.slice(index + 1).every(existsSync)).toBe(true);
    }
    expect(
      (await call<WorkTask>(`/api/work/tasks/${task.id}`)).exportsCleaned,
    ).toBe(true);
    expect(existsSync(path.dirname(task.request.output!))).toBe(false);
    // Cleaning one export cannot invalidate an independently prepared export.
    const other = await call<WorkTask>(
      `/api/work/tasks/${second.id}/apply`,
      {},
    );
    expect((await settled(other.id)).status).toBe("succeeded");
    const retry = await call<WorkTask>(`/api/work/tasks/${task.id}/retry`, {});
    expect(retry.request.output).not.toBe(task.request.output);
    expect((await settled(retry.id)).status).toBe("succeeded");
    expect({ meta: meta(), receipts: receipts() }).toEqual(before);
    expect(await readFile(permanent, "utf8")).toBe("permanent file");
  },
);
it("reports a read-only export cache setting when the server cannot save it", async () => {
  const app = await createApp({
    configStore: { load: async () => ({ export_cache_enabled: false }) },
    access: { publicOrigin: "https://tracktool.test" },
    token: "work-test",
  });
  cleanup.push(() => app.close());
  const url = "/api/settings/export-cache";
  const headers = { host: "tracktool.test", "X-Tracktool-Token": "work-test" };
  expect((await app.inject({ url, headers })).json()).toEqual({
    enabled: false,
    capacityMiB: 512,
    readOnly: true,
  });
  const result = await app.inject({
    url,
    headers,
    method: "POST",
    payload: { enabled: true },
  });
  expect(result.statusCode).toBe(403);
  expect(result.json().error.message).toContain("无法在网页修改");
});

it("toggles the shared export cache without restarting or changing on-demand results", async () => {
  const { dir, config, call, settled } = await server();
  const route = "/api/settings/export-cache";
  expect(await call(route)).toEqual({
    enabled: true,
    capacityMiB: 512,
    readOnly: false,
  });
  for (const body of [
    {},
    { enabled: 0 },
    { capacityMiB: -1 },
    { capacityMiB: 3073 },
    { capacityMiB: 4097 },
    { capacityMiB: 1.1 },
    { capacityMiB: "1" },
    { capacityMiB: 1, enabled: true },
    { enabled: "false" },
    { enabled: false, archive_path: dir },
  ])
    await expect(call(route, body)).rejects.toThrow();
  expect(await call(route, { enabled: false })).toEqual({
    enabled: false,
    capacityMiB: 512,
    readOnly: false,
  });
  expect(JSON.parse(await readFile(config, "utf8")).export_cache_enabled).toBe(
    false,
  );
  const entries = ["Default/2026-10-01 中文.kml"];
  const categories = ["Default"];
  const cache = path.join(
    dir,
    "state",
    "collection-cache",
    "collections-v1.sqlite3",
  );
  const prepare = "/api/work/prepare-export";
  const compare = () =>
    call<CollectionSizes>("/api/work/collection-sizes", {
      categories,
      entries,
    });
  await call(prepare, { entries });
  await expect(call(prepare, { entries: [] })).rejects.toThrow();
  const sizes = await compare();
  expect(sizes.matched).toBe(1);
  expect(existsSync(cache)).toBe(false);
  for (const lightweight of [undefined, false, true]) {
    const plan = await call<WorkTask>(
      "/api/work/preview",
      lightweight === undefined
        ? { operation: "archive:backup", options: { entries } }
        : {
            operation: "archive:rebuild",
            options: {
              entries,
              collection: {
                categories,
                lightweight,
                singlePlacemark: lightweight,
              },
            },
          },
    );
    expect((await settled(plan.id)).status).toBe("succeeded");
    const applied = await call<WorkTask>(
      `/api/work/tasks/${plan.id}/apply`,
      {},
    );
    const task = await settled(applied.id);
    expect(task.status).toBe("succeeded");
    expect(task.output!.paths).toHaveLength(1);
    const { size } = await stat(task.output!.paths[0]!);
    if (lightweight === undefined) expect(size).toBeGreaterThan(0);
    else
      expect(size).toBe(
        lightweight ? sizes.lightweightBytes : sizes.regularBytes,
      );
    expect(existsSync(cache)).toBe(false);
  }
  await call(route, { enabled: true });
  await call(prepare, { entries });
  expect(existsSync(cache)).toBe(true);
  expect(await compare()).toEqual(sizes);
  await call(route, { enabled: false });
  expect(await call(route, { capacityMiB: 1 })).toEqual({
    enabled: false,
    capacityMiB: 1,
    readOnly: false,
  });
  expect(JSON.parse(await readFile(config, "utf8")).export_cache_mib).toBe(1);
  const db = new Database(cache);
  db.exec(`INSERT INTO fragments (archive,entry,source,light,bytes,checksum,stamp,used,payload)
    VALUES ('old','old','old',0,2000000,'','',0,zeroblob(2000000))`);
  db.close();
  const saved = await readFile(cache);
  expect(saved.length).toBeGreaterThan(1024 * 1024);
  await call(prepare, {
    entries,
    encoding: { format: "zip-zstd", compression: "normal" },
  });
  expect(await compare()).toEqual(sizes);
  expect((await readFile(cache)).equals(saved)).toBe(true);
  await call(route, { enabled: true });
  expect(await compare()).toEqual(sizes);
  expect((await stat(cache)).size).toBeLessThanOrEqual(1024 * 1024);
  await expect(
    call(prepare, { entries: ["Default/missing.kml"] }),
  ).rejects.toThrow("已不存在");
});

it("prepares selected ZIP members without creating exports and shares them with the size comparison", async () => {
  const { dir, archive, call } = await server();
  const database = path.join(archive, "archive.sqlite3");
  const entries = ["Default/2026-10-01 中文.kml"];
  const route = "/api/work/prepare-export";
  const encoding = { format: "zip-zstd", compression: "normal" } as const;
  const exportsDir = path.join(dir, "state", "exports");
  expect(await call(route, { entries })).toEqual({ ok: true });
  expect(await call(route, { entries, encoding })).toEqual({ ok: true });
  expect(await readdir(exportsDir)).toEqual([]);
  const client = new ArchiveClient(path.join(dir, "state", "collection-cache"));
  cleanup.push(() => client.close());
  expect(
    (
      await client.collectionSizes(database, {
        categories: ["Default"],
        entries,
      })
    ).matched,
  ).toBe(1);
  await client.execute({
    kind: "backup",
    database,
    entries,
    exportOptions: encoding,
    temporary: true,
    output: path.join(dir, "warm.zip"),
  });
  expect((await client.stats()).parses).toBe(0);
  await expect(
    call(route, { entries: ["Default/missing.kml"] }),
  ).rejects.toThrow("已不存在");
  for (const invalid of [
    { entries: [] },
    { output: dir },
    { encoding: { ...encoding, format: "7zip" } },
    { encoding: { ...encoding, compression: "slow" } },
  ])
    await expect(call(route, invalid)).rejects.toThrow();
});

it("measures both KML layouts in bytes for the same selection without creating exports", async () => {
  const { dir, archive, call, settled } = await server();
  const route = "/api/work/collection-sizes";
  const database = path.join(archive, "archive.sqlite3");
  const entries = [
    "Default/2026-10-01 中文.kml",
    "Default/2025-09-10 山 & 河.kml",
    "Train/2025-09-12 火车.kml",
  ];
  const client = new ArchiveClient(path.join(dir, "state", "collection-cache"));
  cleanup.push(() => client.close());
  const raw = await client.readBytes(database, entries[0]!);
  transaction(database, true, (db) => {
    addEntry(db, entries[1]!, raw, "Default");
    addEntry(db, entries[2]!, raw, "Train");
  });
  const categories = ["Default", "Train", "Flight"] as const;
  const before = await readdir(archive);
  const result = await call<CollectionSizes>(route, { categories, entries });
  expect(result).toMatchObject({
    matched: 3,
    regularSkipped: 0,
    lightweightSkipped: 0,
    sameEntries: true,
  });
  expect(await readdir(archive)).toEqual(before);
  const parses = (await client.stats()).parses;
  for (const lightweight of [false, true]) {
    const exported = await client.execute({
      kind: "rebuild",
      database,
      output: path.join(dir, "outputs"),
      entries,
      collection: {
        singlePlacemark: lightweight,
        lightweight,
        categories: [...categories],
      },
    });
    const sizes = await Promise.all(exported.paths!.map((file) => stat(file)));
    expect(sizes.reduce((sum, file) => sum + file.size, 0)).toBe(
      lightweight ? result.lightweightBytes : result.regularBytes,
    );
  }
  expect((await client.stats()).parses).toBe(parses);
  const selected = await call<CollectionSizes>(route, {
    categories,
    entries,
    omitEmptyCategories: true,
  });
  expect(selected.matched).toBe(3);
  expect(selected.regularBytes).toBeLessThan(result.regularBytes);
  expect(selected.lightweightBytes).toBeLessThan(result.lightweightBytes);
  for (const lightweight of [false, true]) {
    const preview = await call<WorkTask>("/api/work/preview", {
      operation: "archive:rebuild",
      options: {
        entries,
        collection: {
          categories,
          singlePlacemark: lightweight,
          lightweight,
          omitEmptyCategories: true,
        },
      },
    });
    const planned = await settled(preview.id);
    expect(planned.status).toBe("succeeded");
    const applied = await call<WorkTask>(
      `/api/work/tasks/${preview.id}/apply`,
      {},
    );
    const done = await settled(applied.id);
    expect(done.status).toBe("succeeded");
    const files = done.output!.paths;
    expect(files).toEqual(planned.output!.paths);
    expect(files.map((file) => path.basename(file))).toEqual(
      ["Default", "Train"].map(
        (kind) => kind + (lightweight ? ".Lightweight.kml" : ".kml"),
      ),
    );
    const sizes = await Promise.all(files.map((file) => stat(file)));
    expect(sizes.reduce((sum, file) => sum + file.size, 0)).toBe(
      lightweight ? selected.lightweightBytes : selected.regularBytes,
    );
  }
  const empty = { categories: ["Flight"], entries, omitEmptyCategories: true };
  expect(await call(route, empty)).toMatchObject({
    matched: 0,
    regularBytes: 0,
    lightweightBytes: 0,
  });
  await expect(
    client.execute({
      kind: "rebuild",
      database,
      output: path.join(dir, "empty"),
      entries,
      collection: {
        singlePlacemark: false,
        omitEmptyCategories: true,
        categories: ["Flight"],
      },
    }),
  ).rejects.toThrow("没有可聚合导出的行程类别");
  expect(result.lightweightBytes).toBeLessThan(result.regularBytes);
  expect(await call(route, { categories: ["Train"] })).toMatchObject({
    matched: 2,
    regularSkipped: 1,
    lightweightSkipped: 0,
    sameEntries: false,
  });
  expect(await call(route, { categories: ["Flight"], entries })).toMatchObject({
    matched: 0,
  });
  await expect(
    call(route, { categories, entries: ["Default/不存在.kml"] }),
  ).rejects.toThrow("已不存在");
  for (const invalid of [
    { categories: [] },
    { categories, entries: [] },
    { categories, output: dir },
    { categories: ["Train", "Train"] },
  ])
    await expect(call(route, invalid)).rejects.toThrow();
});
it("accepts meter-based simplification for lightweight files", () => {
  expect(
    WorkRequestSchema.safeParse({
      operation: "archive:rebuild",
      options: {
        collection: {
          singlePlacemark: true,
          lightweight: true,
          categories: ["Train"],
          rdpToleranceMeters: 5,
        },
      },
    }).success,
  ).toBe(true);
});
it("rejects empty, duplicate and unknown collection choices", () => {
  for (const collection of [
    { singlePlacemark: true, categories: [] },
    { singlePlacemark: true, categories: ["Train", "Train"] },
    { singlePlacemark: false, categories: ["unknown"] },
    { singlePlacemark: "true", categories: ["Train"] },
    { singlePlacemark: false, categories: ["Train"], lightweight: true },
    { singlePlacemark: true, categories: ["Train"], keepAltitude: true },
    {
      singlePlacemark: true,
      categories: ["Train"],
      lightweight: true,
      includePlacemarkSamples: true,
    },
    ...[-1, NaN, Infinity, "10"].map((rdpToleranceMeters) => ({
      singlePlacemark: true,
      categories: ["Train"],
      rdpToleranceMeters,
    })),
  ]) {
    expect(
      WorkRequestSchema.safeParse({
        operation: "archive:rebuild",
        options: { collection },
      }).success,
    ).toBe(false);
  }
});
it("HTTP rejects stale file/config previews, unknown paths, symlink aliases and unauthenticated uploads", async () => {
  const { dir, config, address, call, settled } = await server(),
    source = path.join(dir, "2026-10-01 a.kml");
  await copyFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml", source);
  const p = await call<WorkTask>("/api/work/preview", {
    operation: "archive:push",
    inputs: [source],
  });
  expect((await settled(p.id)).status).toBe("succeeded");
  await new FileConfigStore({ path: config }).set("log_level", "DEBUG");
  await expect(call(`/api/work/tasks/${p.id}/apply`, {})).rejects.toThrow(
    "变化",
  );
  expect(existsSync(source + "_original")).toBe(false);
  await expect(
    new WorkFiles(path.join(dir, "state"), [dir]).resolve("/etc"),
  ).rejects.toThrow("开放");
  await symlink(source, path.join(dir, "alias.kml"));
  await expect(
    call("/api/work/preview", {
      operation: "archive:push",
      inputs: [path.join(dir, "alias.kml")],
    }),
  ).rejects.toThrow("符号链接");
  const upload = await fetch(address + "/api/work/uploads?name=x.kml", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: "bytes",
  });
  expect(upload.status).toBe(403);
  await expect(
    new WorkFiles(path.join(dir, "state"), [dir]).resolve(
      path.join(dir, "state"),
    ),
  ).rejects.toThrow("任务数据库");
});
it("fingerprints detect same-size edits with preserved mtimes and output collisions", async () => {
  const d = await tmp(),
    file = path.join(d, "track.kml"),
    config = new FileConfigStore({ path: path.join(d, "config.json") });
  await writeFile(file, "abc");
  await utimes(file, 1700000000, 1700000000);
  const files = new WorkFiles(path.join(d, "state"), [d]);
  await files.prepare();
  const runner = new BusinessRunner(files, config);
  const req = body("archive:push");
  req.archive = path.join(d, "trips.sqlite3");
  await copyFile("tests/ts/fixtures/maps/archive.sqlite3", req.archive);
  req.inputs = [file];
  const before = await runner.fingerprint(req, new AbortController().signal);
  await writeFile(file, "xyz");
  await utimes(file, 1700000000, 1700000000);
  expect(await runner.fingerprint(req, new AbortController().signal)).not.toBe(
    before,
  );
  const changed = await runner.fingerprint(req, new AbortController().signal);
  await writeFile(path.join(d, "new-output.kml"), "occupied");
  expect(await runner.fingerprint(req, new AbortController().signal)).not.toBe(
    changed,
  );
});
it("schema rejects removed media operations, arbitrary options and unbounded selections", () => {
  expect(() => WorkRequestSchema.parse({ operation: "shell:exec" })).toThrow();
  expect(() => WorkRequestSchema.parse({ operation: "exif:set" })).toThrow();
  expect(() =>
    WorkRequestSchema.parse({
      operation: "archive:push",
      options: { tags: { "-execute": "1" } },
    }),
  ).toThrow();
  expect(() =>
    WorkRequestSchema.parse({
      operation: "archive:push",
      inputs: Array(501).fill("/a"),
    }),
  ).toThrow();
  expect(new AppError("USER_INPUT", "test").code).toBe("USER_INPUT");
});
it("a killed worker is not replayed and another process can recover its lease", async () => {
  const { spawn } = await import("node:child_process");
  const d = await tmp(),
    file = path.join(d, "tasks.sqlite3");
  const storeModule = new URL(
      "../../dist/node/infrastructure/task-store.js",
      import.meta.url,
    ).href,
    queueModule = new URL(
      "../../dist/node/infrastructure/task-queue.js",
      import.meta.url,
    ).href;
  const script = `import {SqliteTasks} from ${JSON.stringify(storeModule)};import {TaskQueue} from ${JSON.stringify(queueModule)};const q=new TaskQueue(new SqliteTasks(${JSON.stringify(file)}),{normalize:async r=>r,fingerprint:async()=>"x",run:async()=>{console.log("RUNNING");await new Promise(r=>setTimeout(r,60000));return {output:{paths:[]}};}});q.start();const a=await q.preview({operation:"archive:delete",inputs:[],options:{}});console.log(a.id);setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  try {
    await until(
      () => output,
      (v) => v.includes("RUNNING") && /[0-9a-f]{8}-[0-9a-f-]{27}/.test(v),
    );
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
  const restarted = new SqliteTasks(file, () => Date.now() + 16000);
  cleanup.push(() => restarted.close());
  expect(restarted.recover()).toBe(1);
  const task = restarted.read(restarted.list()[0]!.id)!;
  expect(task.status).toBe("interrupted");
  expect(restarted.claim("replacement")).toBeUndefined();
  expect(
    task.events.some(
      (e) => e.event.type === "log" && e.event.message.includes("不会自动重复"),
    ),
  ).toBe(true);
});
it("LAN-bound HTTP accepts local-network uploads while keeping task API token checks", async () => {
  const { app } = await server("0.0.0.0");
  const port = (app.server.address() as { port: number }).port,
    interfaces = os.networkInterfaces();
  const ip =
      Object.values(interfaces)
        .flat()
        .find((i) => i?.family === "IPv4" && !i.internal)?.address ??
      "127.0.0.1",
    base = `http://${ip}:${port}`;
  expect((app.server.address() as { address: string }).address).toBe("0.0.0.0");
  const response = await fetch(base + "/api/work/uploads?name=lan.txt", {
    method: "POST",
    headers: {
      "X-Tracktool-Token": "work-test",
      "Content-Type": "application/octet-stream",
      Origin: base,
    },
    body: "uploaded from another device",
  });
  expect(response.status).toBe(200);
  const data = (await response.json()) as { files: string[] };
  expect(await readFile(data.files[0]!, "utf8")).toBe(
    "uploaded from another device",
  );
  expect((await fetch(base + "/api/work/bootstrap")).status).toBe(403);
});
it("completed task and its events remain readable after closing and reopening the HTTP server", async () => {
  const { dir, archive, config, app, call, settled } = await server();
  const task = await call<WorkTask>("/api/work/preview", {
    operation: "archive:status",
    archive,
  });
  const complete = await settled(task.id);
  expect(complete.status).toBe("succeeded");
  await app.close();
  const next = await createApp({
    configStore: new FileConfigStore({ path: config }),
    token: "restart",
    work: { stateDir: path.join(dir, "state"), roots: [dir], archive },
  });
  const address = await next.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => next.close());
  const response = await fetch(address + "/api/work/tasks/" + task.id, {
      headers: { "X-Tracktool-Token": "restart" },
    }),
    saved = (await response.json()) as WorkTask;
  expect(saved.status).toBe("succeeded");
  expect(saved.events).toEqual(complete.events);
  expect(saved.output).toEqual(complete.output);
});
it("web settings reject every server configuration write while CLI configuration remains available", async () => {
  const { archive, config, call } = await server();
  const before = await readFile(config);
  for (const key of [
    "archive_path",
    "log_level",
    "kml_backup_dir_name",
    "google_api_key",
    "track_tag.Default",
  ]) {
    await expect(
      call("/api/work/settings", { key, value: "changed" }),
    ).rejects.toThrow("只能通过后台配置或 CLI 修改");
  }
  expect(await readFile(config)).toEqual(before);
  expect((await call<{ archive: string }>("/api/work/bootstrap")).archive).toBe(
    archive,
  );
  await new FileConfigStore({ path: config }).set("log_level", "DEBUG");
  expect((await new FileConfigStore({ path: config }).load()).log_level).toBe(
    "DEBUG",
  );
});
it("import preview distinguishes new, duplicate, conflict and invalid files without moving sources", async () => {
  const { dir, archive, call, settled } = await server();
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  const file = path.join(dir, "2026-10-01 导入检查.kml");
  await writeFile(file, bytes);
  const preview = () =>
    call<WorkTask>("/api/work/preview", {
      operation: "archive:push",
      archive,
      inputs: [file],
      options: { keep: true },
    }).then((t) => settled(t.id));
  const fresh = await preview();
  expect(fresh.status).toBe("succeeded");
  expect(fresh.output?.data).toMatchObject({
    import_items: [{ status: "new", category: "Train" }],
  });
  expect(await readFile(file)).toEqual(bytes);
  const applied = await call<WorkTask>(`/api/work/tasks/${fresh.id}/apply`, {});
  expect((await settled(applied.id)).status).toBe("succeeded");
  const duplicate = await preview();
  expect(duplicate.output?.data).toMatchObject({
    import_items: [
      {
        status: "duplicate",
        duplicate: { kind: "current", version: 1, hasMultipleVersions: false },
      },
    ],
  });
  await writeFile(file, bytes.toString().replace("中文轨迹", "重新导出"));
  expect((await preview()).output?.data).toMatchObject({
    import_items: [
      { status: "duplicate", duplicate: { kind: "current", version: 1 } },
    ],
  });
  const changed = Buffer.from(bytes.toString().replace("100 26 0", "100 26 1"));
  await writeFile(file, changed);
  const conflict = await preview();
  expect(conflict.output?.data).toMatchObject({
    import_items: [{ status: "conflict" }],
  });
  const attempted = await call<WorkTask>(
    `/api/work/tasks/${conflict.id}/apply`,
    {},
  );
  expect((await settled(attempted.id)).status).toBe("failed");
  expect(await readFile(file)).toEqual(changed);
  const bad = path.join(dir, "2026-10-01 异常.kml");
  await writeFile(bad, "<kml>");
  const invalid = await call<WorkTask>("/api/work/preview", {
    operation: "archive:push",
    archive,
    inputs: [bad],
    options: { keep: true },
  });
  const result = await settled(invalid.id);
  expect(result.status).toBe("partial");
  expect(result.output?.data).toMatchObject({
    import_items: [{ status: "invalid" }],
  });
  expect(await readFile(bad, "utf8")).toBe("<kml>");
});

it("skips historical bytes under the original path and across categories without changing the archive", async () => {
  const { dir, archive, call, settled } = await server();
  const database = path.join(archive, "archive.sqlite3");
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  const name = "2026-10-01 原始.kml";
  const entryId = transaction(database, true, (db) => {
    const initial = currentEntry(
      db,
      addEntry(db, "Train/2026-10/" + name, bytes, "Train").id,
    );
    publishVersions(db, {
      archive_id: archiveId(db),
      request_key: "edit-import",
      kind: "set_tag",
      algorithm_version: "test",
      params: {},
      inputs: [initial],
      outputs: [
        {
          kind: "version",
          entry_id: initial.entry_id,
          path: initial.path,
          category: "Train",
          raw: Buffer.from(bytes.toString().replace("火车", "地铁")),
        },
      ],
    });
    return initial.entry_id;
  });
  const writer = new ArchiveWriter();
  const before = writer.status(database);
  for (const category of ["Train", "Default"]) {
    const file = path.join(
      dir,
      category === "Train" ? name : "2026-10-02 改名.kml",
    );
    // The original path requires a deep match against v1. The renamed copy still matches by hash.
    await writeFile(
      file,
      category === "Train"
        ? bytes.toString().replace("中文轨迹", "重新导出")
        : bytes,
    );
    const preview = await call<WorkTask>("/api/work/preview", {
      operation: "archive:push",
      archive,
      inputs: [file],
      options: { category },
    });
    const expected = {
      import_items: [
        {
          category,
          entryId,
          status: "duplicate",
          reason: `与「${name}」的历史版本（第 1 版）重复`,
          duplicate: {
            kind: "history",
            filename: name,
            version: 1,
            hasMultipleVersions: true,
          },
        },
      ],
    };
    expect((await settled(preview.id)).output?.data).toMatchObject(expected);
    const applied = await call<WorkTask>(
      `/api/work/tasks/${preview.id}/apply`,
      {},
    );
    expect((await settled(applied.id)).output?.data).toMatchObject(expected);
    expect(writer.status(database)).toEqual(before);
  }
});

it("web import defaults to no Backup and rejects a mixed invalid batch without importing valid files", async () => {
  const { dir, archive, call, settled } = await server();
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  const good = path.join(dir, "2026-10-01 原子入库.kml"),
    bad = path.join(dir, "2026-10-02 异常.kml");
  await writeFile(good, bytes);
  await writeFile(bad, "<kml>");
  const catalog = () =>
    call<{ entries: unknown[] }>("/api/archive", { path: archive });
  const before = (await catalog()).entries.length;
  const mixed = await call<WorkTask>("/api/work/preview", {
    operation: "archive:push",
    archive,
    inputs: [good, bad],
  });
  const rejected = await settled(mixed.id);
  expect(rejected.status).toBe("partial");
  expect(rejected.output?.data).toMatchObject({
    import_items: [{ status: "new" }, { status: "invalid" }],
  });
  await expect(call(`/api/work/tasks/${mixed.id}/apply`, {})).rejects.toThrow();
  expect((await catalog()).entries).toHaveLength(before);
  for (let attempt = 0; attempt < 2; attempt++) {
    const queued = await call<WorkTask>("/api/work/preview", {
      operation: "archive:push",
      archive,
      inputs: [good],
      options: { keep: false },
    });
    const preview = await settled(queued.id);
    expect(preview.request.options.keep).toBe(true);
    expect(preview.output?.data).toMatchObject({
      import_items: [{ status: attempt ? "duplicate" : "new" }],
    });
    const apply = await call<WorkTask>(
      `/api/work/tasks/${queued.id}/apply`,
      {},
    );
    const done = await settled(apply.id);
    expect(done.status, JSON.stringify(done.error)).toBe("succeeded");
    expect(done.output?.committed).toBe(true);
    expect((await catalog()).entries).toHaveLength(before + 1);
    expect(await readFile(good)).toEqual(bytes);
    await expect(stat(path.join(archive, "Backup"))).rejects.toThrow();
  }
});

it("HTTP uploaded imports clean copies after both success and invalid preview, and require reupload", async () => {
  const { address, archive, call, settled } = await server();
  const upload = async (name: string, bytes: Uint8Array) => {
    const response = await fetch(
      address + "/api/work/uploads?name=" + encodeURIComponent(name),
      {
        method: "POST",
        headers: {
          "X-Tracktool-Token": "work-test",
          "Content-Type": "application/octet-stream",
        },
        body: Buffer.from(bytes),
      },
    );
    expect(response.ok).toBe(true);
    return response.json() as Promise<{ files: string[] }>;
  };
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  for (const valid of [true, false]) {
    const batch = await upload(
      valid ? "2026-10-01 清理.kml" : "2026-10-02 坏文件.kml",
      valid ? bytes : Buffer.from("<kml>"),
    );
    const plan = await call<WorkTask>("/api/work/preview", {
      operation: "archive:push",
      archive,
      inputs: batch.files,
    });
    await settled(plan.id);
    let id = plan.id;
    if (valid) {
      expect(existsSync(batch.files[0]!)).toBe(true);
      id = (await call<WorkTask>(`/api/work/tasks/${plan.id}/apply`, {})).id;
      expect((await settled(id)).status).toBe("succeeded");
    }
    const cleaned = await until(
      () => call<WorkTask>("/api/work/tasks/" + id),
      (task) => task.uploadsCleaned === true,
    );
    expect(existsSync(batch.files[0]!)).toBe(false);
    expect(cleaned.request.inputs).toEqual(batch.files);
    await expect(call(`/api/work/tasks/${id}/retry`, {})).rejects.toThrow(
      "重新上传",
    );
    if (valid) {
      expect(
        (await call<WorkTask>(`/api/work/tasks/${plan.id}/apply`, {})).id,
      ).toBe(id);
      const again = await upload("2026-10-01 清理.kml", bytes);
      const repeated = await call<WorkTask>("/api/work/preview", {
        operation: "archive:push",
        archive,
        inputs: again.files,
      });
      expect((await settled(repeated.id)).output?.data).toMatchObject({
        import_items: [{ status: "duplicate" }],
      });
    }
  }
});

it("per-file import names and activity tags match preview and atomic publication", async () => {
  const { dir, archive, call, settled } = await server();
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  const files = [
    path.join(dir, "2026-10-01 原始一.kml"),
    path.join(dir, "2026-10-01 原始二.kml"),
  ];
  for (const file of files) await writeFile(file, bytes);
  const importFiles = [
    { path: files[0], name: "2026-10-02 修改一.kml", tag: "徒步" },
    { path: files[1], name: "2026-10-03 修改二.kml", tag: "飞机" },
  ];
  const plan = await call<WorkTask>("/api/work/preview", {
    operation: "archive:push",
    archive,
    inputs: files,
    options: { importFiles },
  });
  expect((await settled(plan.id)).output?.data).toMatchObject({
    import_items: [
      {
        member: "Default/2026-10/2026-10-02 修改一.kml",
        tag: "徒步",
        sourceTag: "火车",
        status: "new",
      },
      {
        member: "Flight/2026-10/2026-10-03 修改二.kml",
        tag: "飞机",
        sourceTag: "火车",
        status: "new",
      },
    ],
  });
  const applied = await call<WorkTask>(`/api/work/tasks/${plan.id}/apply`, {});
  const done = await settled(applied.id);
  expect(done.status).toBe("succeeded");
  expect(done.output?.data).toMatchObject({
    import_items: [
      {
        member: "Default/2026-10/2026-10-02 修改一.kml",
        tag: "徒步",
        sourceTag: "火车",
        entryId: expect.any(String),
      },
      {
        member: "Flight/2026-10/2026-10-03 修改二.kml",
        tag: "飞机",
        sourceTag: "火车",
        entryId: expect.any(String),
      },
    ],
  });
  expect(
    (await call<WorkTask>(`/api/work/tasks/${plan.id}/apply`, {})).id,
  ).toBe(applied.id);
  expect(await readFile(files[0]!, "utf8")).toContain("<value>徒步</value>");
  expect(await readFile(files[1]!, "utf8")).toContain("<value>飞机</value>");
  const repeated = await call<WorkTask>("/api/work/preview", {
    operation: "archive:push",
    archive,
    inputs: files,
    options: {
      importFiles: [
        { path: files[0], name: "2026-10-02 修改一.kml" },
        { path: files[1], name: "2026-10-03 修改二.kml" },
      ],
    },
  });
  expect((await settled(repeated.id)).output?.data).toMatchObject({
    import_items: [{ status: "duplicate" }, { status: "duplicate" }],
  });
  for (const overrides of [
    [{ path: files[0], name: "../2026-10-01.kml" }],
    [{ path: files[0] }, { path: files[0] }],
    [{ path: files[1] }],
    [{ path: files[0], tag: "不存在" }],
  ])
    await expect(
      call("/api/work/preview", {
        operation: "archive:push",
        archive,
        inputs: [files[0]],
        options: { importFiles: overrides },
      }),
    ).rejects.toThrow();
});

it("commits the import before geocoding, lets other tasks run, and independently cancels and retries the lookup", async () => {
  const { dir, config, call, settled } = await server();
  const archive = path.join(dir, "locations-archive");
  const source = path.join(dir, "2026-10-01 自动位置.kml");
  await copyFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml", source);
  const settings = JSON.parse(await readFile(config, "utf8")) as Record<
    string,
    unknown
  >;
  settings.archive_path = archive;
  settings.auto_fill_locations = true;
  await writeFile(config, JSON.stringify(settings));
  async function run(request: unknown) {
    const queued = await call<WorkTask>("/api/work/preview", request);
    const preview = await settled(queued.id);
    expect(preview.status, JSON.stringify(preview.error)).toBe("succeeded");
    const applied = await call<WorkTask>(
      `/api/work/tasks/${queued.id}/apply`,
      {},
    );
    const task = await settled(applied.id);
    expect(task.status, JSON.stringify(task.error)).toBe("succeeded");
    return task;
  }
  await run({ operation: "archive:init", archive });
  const realFetch = globalThis.fetch;
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (!url.startsWith("https://maps.googleapis.com/maps/api/geocode/json"))
        return realFetch(input, init);
      requested.push(url);
      // The first endpoint was saved; keep the second pending until its task is cancelled.
      if (requested.length === 2)
        await delay(30_000, undefined, { signal: init!.signal! });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            status: "OK",
            results: [
              {
                address_components: [
                  {
                    long_name: "中国",
                    short_name: "CN",
                    types: ["country", "political"],
                  },
                  {
                    long_name: "浙江省",
                    short_name: "ZJ",
                    types: ["administrative_area_level_1", "political"],
                  },
                  {
                    long_name: "杭州市",
                    short_name: "HZ",
                    types: ["locality", "political"],
                  },
                  {
                    long_name: "西湖区",
                    short_name: "XH",
                    types: ["administrative_area_level_3", "political"],
                  },
                ],
                types: ["locality", "political"],
                place_id: "test-place",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
  );
  const imported = await run({
    operation: "archive:push",
    archive,
    inputs: [source],
    options: { keep: true },
  });
  expect(imported.output).toMatchObject({
    committed: true,
    data: {
      import_items: [
        { tag: "火车", status: "new", entryId: expect.any(String) },
      ],
    },
  });
  const id = imported.output!.locationTaskId!;
  expect(id).toBeTruthy();
  await until(
    () => requested.length,
    (n) => n === 2,
  );
  const status = await call<WorkTask>("/api/work/preview", {
    operation: "archive:status",
    archive,
  });
  expect((await settled(status.id)).status).toBe("succeeded");
  const duplicatePlan = await call<WorkTask>("/api/work/preview", {
    operation: "archive:push",
    archive,
    inputs: [source],
  });
  expect((await settled(duplicatePlan.id)).status).toBe("succeeded");
  const child = await call<WorkTask>(`/api/work/tasks/${id}`);
  expect(child.status).toBe("running");
  await call(`/api/work/tasks/${id}/cancel`, { revision: child.revision });
  expect((await settled(id)).status).toBe("cancelled");
  const same = await call<WorkTask>(
    `/api/work/tasks/${imported.previewId}/apply`,
    {},
  );
  expect(same).toMatchObject({
    id: imported.id,
    status: "succeeded",
    output: { locationTaskId: id },
  });
  const db = new Database(path.join(archive, "archive.sqlite3"), {
    readonly: true,
  });
  try {
    expect(db.prepare("SELECT id FROM active_archive_entries").all()).toEqual([
      {
        id: (imported.output!.data as { import_items: { entryId: string }[] })
          .import_items[0]!.entryId,
      },
    ]);
    expect(
      db.prepare("SELECT count(*) n FROM track_endpoint_locations").get(),
    ).toEqual({ n: 1 });
    const retry = await call<WorkTask>(`/api/work/tasks/${id}/retry`, {});
    expect(await settled(retry.id)).toMatchObject({
      status: "succeeded",
      output: { data: { saved: 1 } },
    });
    expect(requested).toHaveLength(3);
    expect(requested[2]).toBe(requested[1]);
    const duplicate = await call<WorkTask>(
      `/api/work/tasks/${duplicatePlan.id}/apply`,
      {},
    );
    const completed = await settled(duplicate.id);
    expect(completed).toMatchObject({
      status: "succeeded",
      output: { data: { import_items: [{ status: "duplicate" }] } },
    });
    expect(completed.output?.locationTaskId).toBeUndefined();
    const rows = db
      .prepare(
        "SELECT endpoint,status,json_extract(location_json,'$.province') province FROM track_endpoint_locations ORDER BY endpoint",
      )
      .all() as { endpoint: string; status: string; province: string }[];
    expect(rows).toEqual([
      { endpoint: "end", status: "complete", province: "浙江省" },
      { endpoint: "start", status: "complete", province: "浙江省" },
    ]);
  } finally {
    db.close();
  }
});

it("returns committed import IDs when a cancellation arrives between the archive commit and task settlement", async () => {
  const { dir, archive, call, settled } = await server();
  const source = path.join(dir, "2024-02-29 晚取消.kml");
  await copyFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml", source);
  const preview = await call<WorkTask>("/api/work/preview", {
    operation: "archive:push",
    archive,
    inputs: [source],
  });
  expect((await settled(preview.id)).status).toBe("succeeded");
  const execute = ArchiveClient.prototype.execute;
  const committed = Promise.withResolvers<void>(),
    reply = Promise.withResolvers<void>();
  let signalAfterCommit: AbortSignal | undefined;
  const spy = vi
    .spyOn(ArchiveClient.prototype, "execute")
    .mockImplementation(async function (this: ArchiveClient, req, signal) {
      const result = await execute.call(this, req, signal);
      if (req.kind === "push") {
        signalAfterCommit = signal;
        committed.resolve();
        await reply.promise;
      }
      return result;
    });
  try {
    const task = await call<WorkTask>(
      `/api/work/tasks/${preview.id}/apply`,
      {},
    );
    await committed.promise;
    const current = await call<WorkTask>(`/api/work/tasks/${task.id}`);
    await call(`/api/work/tasks/${task.id}/cancel`, {
      revision: current.revision,
    });
    await until(() => signalAfterCommit?.aborted, Boolean);
    reply.resolve();
    const saved = await settled(task.id);
    const catalog = await call<{ entries: { id: string; name: string }[] }>(
      "/api/archive",
      { path: archive },
    );
    const entry = catalog.entries.find((e) => e.name === path.basename(source));
    expect(entry).toBeDefined();
    expect(saved).toMatchObject({
      status: "succeeded",
      output: {
        committed: true,
        data: { import_items: [{ entryId: entry!.id, status: "new" }] },
      },
    });
    expect(saved.output?.locationTaskId).toBeUndefined();
  } finally {
    reply.resolve();
    spy.mockRestore();
  }
});

it("batch preview catches internal name conflicts without writing and rechecks after removing a file", async () => {
  const { dir, archive, call, settled } = await server();
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  const files = [
    path.join(dir, "2026-10-01 第一.kml"),
    path.join(dir, "2026-10-01 第二.kml"),
  ];
  await writeFile(files[0]!, bytes);
  await writeFile(files[1]!, bytes.toString().replace("100 26 0", "100 26 1"));
  const catalog = async () =>
    (
      await call<{ entries: unknown[] }>("/api/archive", {
        path: archive,
      })
    ).entries;
  const before = await catalog();
  const preview = async (inputs: string[]) =>
    settled(
      (
        await call<WorkTask>("/api/work/preview", {
          operation: "archive:push",
          archive,
          inputs,
          options: {
            importFiles: inputs.map((path) => ({
              path,
              name: "2026-10-01 同名.kml",
            })),
          },
        })
      ).id,
    );
  const conflict = await preview(files);
  expect(conflict.output?.data).toMatchObject({
    import_items: [{ status: "new" }, { status: "conflict" }],
  });
  expect(await catalog()).toEqual(before);
  const rejected = await call<WorkTask>(
    `/api/work/tasks/${conflict.id}/apply`,
    {},
  );
  expect((await settled(rejected.id)).status).toBe("failed");
  expect(await catalog()).toEqual(before);
  await writeFile(
    files[1]!,
    bytes.toString().replace("中文轨迹", "同一批次重新导出"),
  );
  const duplicate = await preview(files);
  expect(duplicate.output?.data).toMatchObject({
    import_items: [{ status: "new" }, { status: "duplicate" }],
  });
  expect(await catalog()).toEqual(before);
  const remaining = await preview([files[1]!]);
  expect(remaining.output?.data).toMatchObject({
    import_items: [{ status: "new" }],
  });
  expect(await catalog()).toEqual(before);
  const applied = await call<WorkTask>(
    `/api/work/tasks/${remaining.id}/apply`,
    {},
  );
  expect((await settled(applied.id)).status).toBe("succeeded");
  expect(await catalog()).toHaveLength(before.length + 1);
});

it("reads a managed upload once for validation and rechecks a changed staged file", async () => {
  const { address, call, settled, archive } = await server();
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  async function upload(name: string) {
    const response = await fetch(
      address + "/api/work/uploads?name=" + encodeURIComponent(name),
      {
        method: "POST",
        headers: {
          "X-Tracktool-Token": "work-test",
          "Content-Type": "application/octet-stream",
        },
        body: bytes,
      },
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { files: string[] }).files[0]!;
  }
  const file = await upload("2026-10-01 管理暂存.kml");
  const read = vi.spyOn(LocalKmlFiles.prototype, "read");
  try {
    async function preview(source: string) {
      const queued = await call<WorkTask>("/api/work/preview", {
        operation: "archive:push",
        archive,
        inputs: [source],
      });
      return settled(queued.id);
    }
    const first = await preview(file);
    expect(first.status).toBe("succeeded");
    const again = await preview(file);
    expect(again.status).toBe("succeeded");
    const applied = await call<WorkTask>(
      `/api/work/tasks/${again.id}/apply`,
      {},
    );
    expect((await settled(applied.id)).status).toBe("succeeded");
    expect(read.mock.calls.filter(([p]) => p === file)).toHaveLength(1);

    const modified = await upload("2026-10-01 修改暂存.kml");
    const plan = await preview(modified);
    const info = await stat(modified);
    await chmod(modified, 0o600);
    await writeFile(
      modified,
      Buffer.from(bytes.toString().replace("火车", "飞机")),
    );
    await utimes(modified, info.atime, info.mtime);
    await expect(
      call(`/api/work/tasks/${plan.id}/apply`, {}),
    ).rejects.toThrow();
    expect((await preview(modified)).output?.data).toMatchObject({
      import_items: [{ tag: "飞机" }],
    });
  } finally {
    read.mockRestore();
  }
});

it("incremental import previews reuse parsing while refreshing config, archive and content changes", async () => {
  const { dir, archive, config, call, settled } = await server();
  const bytes = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  const files = [
    path.join(dir, "2026-10-01 缓存一.kml"),
    path.join(dir, "2026-10-01 缓存二.kml"),
  ];
  for (const file of files) await writeFile(file, bytes);
  const xml = vi.spyOn(XmlWorkers.prototype, "run");
  const overrides = files.map((path, index) => ({
    path,
    name: `2026-10-01 缓存${index}.kml`,
    tag: undefined as string | undefined,
  }));
  const preview = async () =>
    settled(
      (
        await call<WorkTask>("/api/work/preview", {
          operation: "archive:push",
          archive,
          inputs: files,
          options: { importFiles: overrides },
        })
      ).id,
    );
  try {
    const first = await preview();
    expect(first.status).toBe("succeeded");
    expect(xml.mock.calls.map((call) => call[1].kind)).toEqual([
      "import-summary",
      "import-summary",
    ]);
    overrides[0]!.name = "2026-10-02 改名.kml";
    expect((await preview()).output?.data).toMatchObject({
      import_items: [
        { status: "new" },
        {
          status: "duplicate",
          reason: "与本批次的「2026-10-02 改名.kml」重复",
        },
      ],
    });
    expect(xml).toHaveBeenCalledTimes(2);
    overrides[0]!.tag = "徒步";
    expect((await preview()).output?.data).toMatchObject({
      import_items: [{ status: "new" }, { status: "new" }],
    });
    expect(xml).toHaveBeenCalledTimes(3);
    expect(xml.mock.calls[2]![1].kind).toBe("edit");
    await preview();
    expect(xml).toHaveBeenCalledTimes(3);
    const previousStat = await stat(files[1]!);
    const changed = Buffer.from(bytes.toString().replace("火车", "飞机"));
    expect(changed.length).toBe(bytes.length);
    await writeFile(files[1]!, changed);
    await utimes(files[1]!, previousStat.atime, previousStat.mtime);
    const updated = await preview();
    expect(updated.output?.data).toMatchObject({
      import_items: expect.arrayContaining([
        {
          path: files[1],
          member: "Flight/2026-10/2026-10-01 缓存1.kml",
          category: "Flight",
          tag: "飞机",
          sourceTag: "飞机",
          status: "new",
          reason: "新增轨迹",
        },
      ]),
    });
    expect(xml).toHaveBeenCalledTimes(4);
    const settings = await new FileConfigStore({ path: config }).load();
    settings["track_tag.Flight"] = (
      settings["track_tag.Flight"] as string[]
    ).filter((tag) => tag !== "飞机");
    settings["track_tag.Train"] = [
      ...(settings["track_tag.Train"] as string[]),
      "飞机",
    ];
    await writeFile(config, JSON.stringify(settings));
    await expect(
      call(`/api/work/tasks/${updated.id}/apply`, {}),
    ).rejects.toThrow();
    const recategorized = await preview();
    expect(recategorized.output?.data).toMatchObject({
      import_items: expect.arrayContaining([
        expect.objectContaining({ path: files[1], category: "Train" }),
      ]),
    });
    expect(xml).toHaveBeenCalledTimes(4);
    const copy = path.join(dir, "2026-10-01 另一个来源.kml");
    await writeFile(copy, changed);
    const other = await settled(
      (
        await call<WorkTask>("/api/work/preview", {
          operation: "archive:push",
          archive,
          inputs: [copy],
          options: { importFiles: [{ path: copy, name: overrides[1]!.name }] },
        })
      ).id,
    );
    xml.mockClear();
    const apply = await call<WorkTask>(`/api/work/tasks/${other.id}/apply`, {});
    expect((await settled(apply.id)).status).toBe("succeeded");
    expect(
      xml.mock.calls.filter((call) => call[1].kind === "import-summary"),
    ).toHaveLength(0);
    await expect(
      call(`/api/work/tasks/${recategorized.id}/apply`, {}),
    ).rejects.toThrow();
    xml.mockClear();
    const latest = await preview();
    expect(latest.output?.data).toMatchObject({
      import_items: expect.arrayContaining([
        expect.objectContaining({ path: files[1], status: "duplicate" }),
      ]),
    });
    expect(xml).not.toHaveBeenCalled();
    expect(await readFile(files[0]!)).toEqual(bytes);
  } finally {
    xml.mockRestore();
  }
});

it("reads progress timestamps consistently from individual tasks and summaries", async () => {
  let now = 10_000;
  const store = new SqliteTasks(
    path.join(await tmp(), "progress.sqlite3"),
    () => now,
  );
  cleanup.push(() => store.close());
  const task = store.enqueue(body());
  store.claim("owner");
  now = 20_000;
  store.progress(task.id, "owner", 1, 2);
  const updatedAt = new Date(now).toISOString();
  expect(store.read(task.id)).toMatchObject({
    updatedAt,
    progress: { completed: 1, total: 2 },
  });
  expect(store.list().find((item) => item.id === task.id)).toMatchObject({
    updatedAt,
    progress: { completed: 1, total: 2 },
  });
});
