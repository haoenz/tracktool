import { randomUUID } from "node:crypto";
import { AppError, checkCancelled, errorInfo } from "../domain/errors.js";
import type { WorkRunner } from "../services/work-ports.js";
import type { WorkRequest, WorkTask } from "../shared/work.js";
import { READ_OPERATIONS, WorkRequestSchema } from "../shared/work.js";
import { SqliteTasks, type TaskLane } from "./task-store.js";
import type { EditApply, EditPreview } from "../shared/track-edit.js";
export class TaskQueue {
  private owner = randomUUID();
  private timer?: ReturnType<typeof setInterval>;
  private active = new Map<
    TaskLane,
    { controller: AbortController; done: Promise<void> }
  >();
  private closed = false;
  /** Raised once a task reaches a terminal state so staging files can settle. */
  onTaskSettled?: () => void;
  constructor(
    readonly store: SqliteTasks,
    readonly runner: WorkRunner,
  ) {}
  start() {
    this.store.recover();
    this.timer = setInterval(() => this.tick(), 500);
    this.timer.unref();
    this.tick();
  }
  async preview(request: WorkRequest): Promise<WorkTask> {
    if (
      request.operation === "archive:fill-locations" ||
      request.options?.locations
    )
      throw new AppError("USER_INPUT", "自动行政区补全由成功的入库任务创建");
    if (request.operation === "track:apply")
      throw new AppError(
        "USER_INPUT",
        "应用编辑必须使用专用应用接口，不能作为预览执行",
      );
    const normalized = await this.runner.normalize(
      WorkRequestSchema.parse(request),
    );
    const task = this.store.enqueue(normalized);
    this.tick();
    return this.store.public(task);
  }
  async apply(id: string): Promise<WorkTask> {
    const preview = this.store.read(id);
    if (preview?.request.operation === "track:preview") {
      const value = preview.output?.data as EditPreview | undefined;
      if (preview.status !== "succeeded" || !value)
        throw new AppError("USER_INPUT", "请先完成编辑预览");
      return this.applyEdit({
        schema: 1,
        archive_id: value.archive_id,
        preview_id: value.preview_id,
        preview_sha256: value.preview_sha256,
        request_key: `apply:${value.preview_id}`,
      });
    }
    // Retrying a lost HTTP response must return the same import, never enqueue it twice.
    if (preview?.request.operation === "archive:push") {
      const applied = this.store.db
        .prepare("SELECT id FROM tasks WHERE preview_id=?")
        .get(id) as { id: string } | undefined;
      if (applied) return this.store.public(this.store.read(applied.id)!);
    }
    if (preview?.uploadsCleaned)
      throw new AppError("USER_INPUT", "暂存副本已清理，请重新上传");
    if (preview?.exportsCleaned)
      throw new AppError("USER_INPUT", "临时导出文件已清理，请重新导出");
    if (!preview || READ_OPERATIONS.includes(preview.request.operation))
      throw new AppError("USER_INPUT", "此任务不能提交执行");
    if (
      preview.status !== "succeeded" ||
      preview.mode !== "plan" ||
      !preview.fingerprint
    )
      throw new AppError("USER_INPUT", "请先完成无错误的预览");
    const request = WorkRequestSchema.parse(preview.request);
    const current = await this.runner.fingerprint(
      request,
      new AbortController().signal,
    );
    if (current !== preview.fingerprint)
      throw new AppError(
        "USER_INPUT",
        "文件、输出目录、配置或归档已变化，请重新预览",
      );
    const task = this.store.enqueue(request, preview);
    this.tick();
    return this.store.public(task);
  }
  async retry(id: string): Promise<WorkTask> {
    const task = this.store.read(id);
    if (!task || ["queued", "running"].includes(task.status))
      throw new AppError("USER_INPUT", "任务尚未结束");
    if (
      task.request.operation === "track:apply" &&
      task.request.options.trackApply
    )
      return this.applyEdit(task.request.options.trackApply);
    if (task.uploadsCleaned)
      throw new AppError("USER_INPUT", "暂存副本已清理，请重新上传");
    const request = WorkRequestSchema.parse(task.request);
    if (request.operation === "archive:fill-locations") {
      const retry = this.store.enqueue(request, undefined, true);
      this.tick();
      return this.store.public(retry);
    }
    if (["archive:backup", "archive:rebuild"].includes(request.operation))
      delete request.output;
    if (request.options.trackPreview)
      request.options.trackPreview.id = randomUUID();
    return this.preview(request);
  }
  async applyEdit(input: EditApply): Promise<WorkTask> {
    const request = await this.runner.normalize(
      WorkRequestSchema.parse({
        operation: "track:apply",
        options: { trackApply: input },
      }),
    );
    const task = this.store.enqueue(request, undefined, true);
    this.tick();
    return this.store.public(task);
  }
  private tick() {
    if (this.closed) return;
    for (const lane of ["work", "locations"] as const) {
      if (this.active.has(lane)) continue;
      try {
        const task = this.store.claim(this.owner, lane);
        if (!task) continue;
        const controller = new AbortController();
        const done = this.execute(task.id, controller).finally(() => {
          this.active.delete(lane);
          try {
            if (lane === "work") this.onTaskSettled?.();
          } catch {
            /* Cleanup retries on the periodic sweep. */
          }
          if (!this.closed) this.tick();
        });
        this.active.set(lane, { controller, done });
      } catch {
        /* A competing writer may briefly hold SQLite; next tick retries. */
      }
    }
  }
  private async execute(id: string, controller: AbortController) {
    const heartbeat = setInterval(() => {
      try {
        if (!this.store.heartbeat(id, this.owner)) controller.abort();
      } catch {
        controller.abort();
      }
    }, 500);
    heartbeat.unref();
    const task = this.store.read(id)!;
    let lastProgress = 0;
    try {
      const request = WorkRequestSchema.parse(task.request);
      if (request.operation.startsWith("track:")) {
        if ((request.operation === "track:apply") !== (task.mode === "apply"))
          throw new AppError("USER_INPUT", "编辑任务阶段不匹配");
        const result = await this.runner.run(
          request,
          task.mode,
          controller.signal,
          () => {},
          { id, owner: this.owner },
        );
        if (!result.output.committed) checkCancelled(controller.signal);
        this.store.finish(id, this.owner, "succeeded", result);
        return;
      }
      const locations = request.operation === "archive:fill-locations";
      const before = locations
        ? undefined
        : await this.runner.fingerprint(request, controller.signal);
      if (task.mode === "apply" && !locations) {
        const preview = this.store.read(task.previewId!);
        if (
          !preview?.expiresAt ||
          Date.parse(preview.expiresAt) < Date.now() ||
          before !== task.fingerprint
        )
          throw new AppError(
            "USER_INPUT",
            "排队期间计划已过期或输入已变化，请重新预览",
          );
        // Re-run all business checks immediately before any writes, with paid calls disabled.
        const checked = await this.runner.run(
          request,
          "plan",
          controller.signal,
          () => {},
        );
        if (checked.result?.exitCode)
          throw new AppError("USER_INPUT", "执行前检查发现冲突，请重新预览");
        if (
          before !== (await this.runner.fingerprint(request, controller.signal))
        )
          throw new AppError("USER_INPUT", "执行前文件已变化，请重新预览");
      }
      const result = await this.runner.run(
        request,
        task.mode,
        controller.signal,
        (event) => {
          checkCancelled(controller.signal);
          if (event.type === "progress") {
            // Coalesce: a full row rewrite per file dominated batch runs, and
            // the UI polls slower than this budget.
            const at = Date.now();
            if (at - lastProgress < 250 && event.completed < event.total)
              return;
            lastProgress = at;
            this.store.progress(id, this.owner, event.completed, event.total);
            return;
          }
          this.store.change(
            id,
            () => {},
            [
              {
                ...event,
                ...(event.type === "log"
                  ? { message: event.message.slice(0, 4000) }
                  : {}),
              },
            ],
            this.owner,
          );
        },
      );
      if (!result.output.committed) checkCancelled(controller.signal);
      if (
        task.mode === "plan" &&
        before !== (await this.runner.fingerprint(request, controller.signal))
      )
        throw new AppError("USER_INPUT", "预览期间输入发生变化，请重新预览");
      this.store.finish(
        id,
        this.owner,
        result.result?.exitCode ? "partial" : "succeeded",
        { ...result, ...(task.mode === "plan" ? { fingerprint: before } : {}) },
      );
    } catch (error) {
      try {
        this.store.finish(
          id,
          this.owner,
          this.closed
            ? "interrupted"
            : controller.signal.aborted
              ? "cancelled"
              : "failed",
          {
            error: errorInfo(
              error instanceof AppError
                ? error
                : new AppError(
                    "TOOL",
                    error instanceof Error ? error.message : String(error),
                  ),
            ),
          },
        );
      } catch {
        /* Lost lease: the owning process/recovery controls state. */
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.all([...this.active.values()].map((job) => job.done));
    this.store.close();
  }
}
