import { lstat } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import { publicConfig } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import { ArchiveClient } from "../infrastructure/archive/client.js";
import { EditPreviews } from "../infrastructure/archive/edit-previews.js";
import { ExportCleanup } from "../infrastructure/export-cleanup.js";
import { userStateDir } from "../infrastructure/paths.js";
import { TaskQueue } from "../infrastructure/task-queue.js";
import { SqliteTasks } from "../infrastructure/task-store.js";
import { UploadCleanup } from "../infrastructure/upload-cleanup.js";
import { WorkFiles } from "../infrastructure/work-files.js";
import { BusinessRunner } from "../infrastructure/work-runner.js";
import type { ConfigStore } from "../services/ports.js";
import { exportEncoding } from "../shared/export-format.js";
import { CollectionSizeRequestSchema } from "../shared/collection-export.js";
import { WorkRequestSchema } from "../shared/work.js";
import { trackRoutes } from "./tracks.js";
export interface WorkOptions {
  stateDir?: string;
  roots?: string[];
  archive?: string;
}
export function workRoutes(
  app: FastifyInstance,
  configStore: ConfigStore,
  envKey?: string,
  options?: WorkOptions,
) {
  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  let engine:
    | Promise<{
        queue: TaskQueue;
        files: WorkFiles;
        sizePreview: ArchiveClient;
        edits: EditPreviews;
        runner: BusinessRunner;
        exports: ExportCleanup;
      }>
    | undefined;
  const get = () =>
    (engine ??= (async () => {
      const config = await configStore.load();
      const stateDir = path.resolve(options?.stateDir ?? userStateDir());
      const roots = [
        ...new Set(
          (
            options?.roots ?? [
              process.cwd(),
              options?.archive || String(config.archive_path || ""),
            ]
          )
            .filter(Boolean)
            .map((p) => path.resolve(p)),
        ),
      ];
      const files = new WorkFiles(stateDir, roots);
      await files.prepare();
      const store = new SqliteTasks(path.join(stateDir, "tasks.sqlite3")),
        edits = new EditPreviews(path.join(stateDir, "tasks.sqlite3")),
        runner = new BusinessRunner(
          files,
          configStore,
          envKey,
          options?.archive,
          edits,
        ),
        queue = new TaskQueue(store, runner);
      await files.sweep(
        store
          .list()
          .filter((t) => ["running", "queued"].includes(t.status))
          .flatMap((t) => [
            ...t.request.inputs,
            t.request.output ?? "",
            t.request.archive ?? "",
          ]),
      );
      const cleanup = new UploadCleanup(store, files);
      const exports = new ExportCleanup(store, files);
      queue.start();
      let lastRetain = 0;
      const sweep = () => {
        try {
          cleanup.sweep();
        } catch (error) {
          app.log.warn({ err: error }, "Upload cleanup will retry");
        }
        try {
          exports.sweep();
        } catch (error) {
          app.log.warn({ err: error }, "Export cleanup will retry");
        }
        // Retention is a full table pass; hourly is plenty.
        if (Date.now() - lastRetain > 3600_000) {
          lastRetain = Date.now();
          try {
            store.retain();
          } catch (error) {
            app.log.warn({ err: error }, "Task retention will retry");
          }
        }
      };
      queue.onTaskSettled = sweep;
      sweep();
      // Both sweeps scan every task, so they run when a task settles and only
      // as a coarse safety net on a timer.
      cleanupTimer = setInterval(sweep, 60_000);
      cleanupTimer.unref();
      // Full-library comparisons must not queue behind edits or block track details.
      const sizePreview = new ArchiveClient(files.collectionCache);
      return { queue, files, edits, runner, exports, sizePreview };
    })());
  if (options)
    app.addHook("onReady", async () => {
      await get();
    });
  app.addHook("onClose", async () => {
    clearInterval(cleanupTimer);
    if (engine) {
      const value = await engine;
      clearInterval(cleanupTimer);
      await value.sizePreview.close();
      await value.queue.close();
      value.edits.close();
    }
  });
  trackRoutes(app, async () => {
    const value = await get();
    return {
      queue: value.queue,
      edits: value.edits,
      file: await value.runner.trackDatabase(),
    };
  });
  app.get("/api/work/bootstrap", async () => ({
    roots: (await get()).files.roots,
    archive:
      options?.archive ?? String((await configStore.load()).archive_path ?? ""),
    config: publicConfig(await configStore.load(), envKey),
  }));
  app.addContentTypeParser(
    "application/octet-stream",
    (_request, payload, done) => done(null, payload),
  );
  app.post("/api/work/uploads", async (request) => {
    const query = z
      .object({ name: z.string().min(1), id: z.string().optional() })
      .parse(request.query);
    return (await get()).files.upload(
      query.name,
      request.body as Readable,
      query.id,
    );
  });
  app.post("/api/work/uploads/:id/cleanup", async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params),
      { files, queue } = await get();
    const directory = path.join(files.uploads, id);
    if (
      queue.store
        .list()
        .some(
          (t) =>
            ["queued", "running"].includes(t.status) &&
            [
              ...t.request.inputs,
              t.request.output ?? "",
              t.request.archive ?? "",
            ].some(
              (p) => p === directory || p.startsWith(directory + path.sep),
            ),
        )
    )
      throw new AppError("USER_INPUT", "此批次仍有排队或执行中的任务");
    await files.cleanup(id);
    return { ok: true };
  });
  const taskId = (params: unknown) =>
    z.object({ id: z.string().uuid() }).parse(params).id;
  app.get("/api/work/tasks/:id", async (request) => {
    const task = (await get()).queue.store.read(taskId(request.params));
    if (!task) throw new AppError("USER_INPUT", "任务不存在");
    return (await get()).queue.store.public(task);
  });
  app.post("/api/work/collection-sizes", async (request, reply) => {
    const selection = CollectionSizeRequestSchema.parse(request.body);
    const controller = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    const { runner, sizePreview } = await get();
    const file = await runner.trackDatabase();
    reply.header("Cache-Control", "no-store");
    return sizePreview.collectionSizes(file, selection, controller.signal);
  });
  app.post("/api/work/preview", async (request) => {
    const input = WorkRequestSchema.parse(request.body);
    if (
      ["archive:backup", "archive:rebuild"].includes(input.operation) &&
      input.output !== undefined
    )
      throw new AppError(
        "USER_INPUT",
        "网页导出使用临时文件，不接受服务端输出路径",
      );
    return (await get()).queue.preview(input);
  });
  app.post("/api/work/tasks/:id/apply", async (request) =>
    (await get()).queue.apply(taskId(request.params)),
  );
  app.post("/api/work/tasks/:id/retry", async (request) =>
    (await get()).queue.retry(taskId(request.params)),
  );
  app.post("/api/work/tasks/:id/cancel", async (request) => {
    const { revision } = z
        .object({ revision: z.number().int().nonnegative() })
        .parse(request.body),
      { queue } = await get();
    return queue.store.public(
      queue.store.cancel(taskId(request.params), revision),
    );
  });
  app.get("/api/work/tasks/:id/download", async (request, reply) => {
    const { index } = z
        .object({ index: z.coerce.number().int().nonnegative() })
        .parse(request.query),
      { queue, files, exports } = await get(),
      task = queue.store.read(taskId(request.params));
    if (
      !task ||
      task.mode !== "apply" ||
      ["queued", "running"].includes(task.status) ||
      !task.output?.paths[index]
    )
      throw new AppError("USER_INPUT", "结果尚不可下载");
    if (task.exportsCleaned || task.downloadedFiles?.includes(index))
      throw new AppError("USER_INPUT", "临时导出文件已清理，请重新导出");
    const release = exports.hold(task);
    reply.raw.once("close", release);
    const file = await files.resolve(task.output.paths[index]!);
    if (!(await lstat(file)).isFile())
      throw new AppError("USER_INPUT", "结果文件已移动或清理");
    reply.header(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file)).replaceAll("'", "%27")}`,
    );
    const stream = createReadStream(file);
    stream.once("error", release);
    reply.header("Cache-Control", "no-store");
    return reply
      .type(
        task.request.operation === "archive:backup"
          ? exportEncoding(task.request.options).contentType
          : "application/octet-stream",
      )
      .send(stream);
  });
  app.post("/api/work/tasks/:id/download-complete", async (request) => {
    const { index } = z
      .object({ index: z.number().int().nonnegative() })
      .strict()
      .parse(request.body);
    return (await get()).exports.complete(taskId(request.params), index);
  });
  app.post("/api/work/settings", async () => {
    throw new AppError("FORBIDDEN", "服务配置只能通过后台配置或 CLI 修改");
  });
}
