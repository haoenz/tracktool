import type { ArchiveInput, Category } from "../domain/archive.js";
import { entryName } from "../domain/archive.js";
import { tagMap } from "../domain/config.js";
import { AppError, checkCancelled, errorInfo } from "../domain/errors.js";
import type { BatchResult } from "../shared/contracts.js";
import type {
  ImportDuplicate,
  ImportItem,
  WorkRequest,
} from "../shared/work.js";
import type { Context } from "./context.js";

export type Decision =
  | { status: "new" | "conflict"; reason: string }
  | {
      status: "duplicate";
      reason: string;
      duplicate: ImportDuplicate;
      match: { id: string; active: boolean } | { index: number };
    };

export type PreviewTag = { path: string; tag: string; sha256: string };

export interface ImportBatchPorts {
  inspect(
    file: string,
    tag?: string,
  ): Promise<{ name: string; sourceSha: string; tag: string; sha256: string }>;
  plan(candidates: ArchiveInput[], changes: PreviewTag[]): Promise<Decision[]>;
}

export async function planImportBatch(
  ctx: Context,
  files: readonly string[],
  options: WorkRequest["options"],
  ports: ImportBatchPorts,
) {
  const { signal, config, mode, report } = ctx;
  let result: BatchResult | undefined;
  const candidates: ArchiveInput[] = [];
  const tagChanges: PreviewTag[] = [];
  const items: ImportItem[] = [];
  const failures = new Map<string, ReturnType<typeof errorInfo>>();
  const adjustments = new Map(
    (options.importFiles ?? []).map((item) => [item.path, item]),
  );
  const tags = tagMap(config);
  for (const file of files) {
    checkCancelled(signal);
    let sourceTag: string | undefined;
    try {
      const adjustment = adjustments.get(file);
      const tag = adjustment?.tag;
      const summary = await ports.inspect(file, tag);
      sourceTag = summary.tag || undefined;
      if (tag !== undefined && !tags.has(tag))
        throw new AppError("USER_INPUT", `未知活动标签：${tag}`);
      const chosen = ((tag !== undefined ? tags.get(tag) : undefined) ??
        options.category ??
        tags.get(summary.tag)) as Category | undefined;
      if (!chosen)
        throw new AppError("USER_INPUT", "无法识别活动标签，请选择活动标签");
      const name = adjustment?.name ?? summary.name;
      const member = entryName(name, chosen);
      candidates.push({
        source: file,
        member,
        category: chosen,
        sha256: summary.sha256,
      });
      if (tag !== undefined && tag !== summary.tag)
        tagChanges.push({ path: file, tag, sha256: summary.sourceSha });
      items.push({
        path: file,
        member,
        category: chosen,
        tag: tag ?? sourceTag,
        sourceTag,
        status: "new",
        reason: "新增轨迹",
      });
    } catch (e) {
      if (e instanceof AppError && e.code === "CANCELLED") throw e;
      failures.set(file, errorInfo(e));
      items.push({
        path: file,
        tag: sourceTag,
        sourceTag,
        status: "invalid",
        reason: e instanceof Error ? e.message : String(e),
      });
    }
    report({
      type: "progress",
      completed: items.length,
      total: files.length,
    });
  }
  const plan = await ports.plan(candidates, tagChanges);
  let index = 0;
  for (const item of items) {
    if (item.status === "invalid") continue;
    const decision = plan[index++]!;
    item.status = decision.status;
    item.reason = decision.reason;
    if (decision.status === "duplicate") {
      item.duplicate = decision.duplicate;
      if ("id" in decision.match && decision.match.active)
        item.entryId = decision.match.id;
    }
  }
  if (
    mode === "apply" &&
    items.some((i) => i.status === "invalid" || i.status === "conflict")
  )
    throw new AppError(
      "USER_INPUT",
      "入库校验失败，本批次未写入任何轨迹；请修正后重新上传",
    );
  // Conflicts retain their existing successful-plan status and are blocked by apply.
  if (!items.some((item) => item.status === "conflict")) {
    result = {
      items: items.map((item) =>
        item.status === "invalid"
          ? {
              status: "failed",
              path: item.path,
              error: failures.get(item.path)!,
            }
          : { status: "succeeded", path: item.path },
      ),
      exitCode: items.some((item) => item.status === "invalid") ? 3 : 0,
    };
  }
  return { candidates, tagChanges, items, result };
}
