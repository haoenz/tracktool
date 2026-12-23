import { requestWorkTask } from "../api/api.js";
import type { ImportItem, WorkTask } from "../../shared/work.js";
import type { Row } from "./import-rows.js";

export type ImportPlan = {
  rows: Row[];
  planId: string;
  applyId?: string;
  applying: boolean;
};

export function previewImport(archive: string, uploaded: Row[]) {
  return requestWorkTask("/api/work/preview", {
    operation: "archive:push",
    archive,
    inputs: uploaded.map((row) => row.path),
    options: {
      retainUploads: true,
      importFiles: uploaded.map((row) => ({
        path: row.path,
        name: row.name,
        tag: row.tag,
      })),
    },
  });
}

export async function applyImport(confirmed: ImportPlan) {
  let applied: WorkTask;
  try {
    // Retrying a lost response resumes the same idempotent batch operation.
    applied = confirmed.applyId
      ? await requestWorkTask(`/api/work/tasks/${confirmed.applyId}`)
      : await requestWorkTask(`/api/work/tasks/${confirmed.planId}/apply`, {});
  } catch (error) {
    if (
      !confirmed.applyId &&
      !(error instanceof TypeError || error instanceof SyntaxError)
    )
      confirmed.applying = false;
    throw error;
  }
  confirmed.applyId = applied.id;
  return applied;
}
export function results(task: WorkTask) {
  return (
    (task.output?.data as { import_items?: ImportItem[] } | undefined)
      ?.import_items ?? []
  );
}

export function updatePreview(row: Row, plan: WorkTask, stopped: boolean) {
  row.reusableUntil =
    ["succeeded", "partial"].includes(plan.status) && !plan.uploadsCleaned
      ? plan.expiresAt
        ? Date.parse(plan.expiresAt)
        : Date.parse(plan.updatedAt) + 15 * 60_000
      : 0;
  const result = results(plan).find((item) => item.path === row.path);
  row.result = result;
  if (result?.sourceTag) row.detectedTag = result.sourceTag;
  if (
    stopped ||
    !["succeeded", "partial"].includes(plan.status) ||
    !result ||
    ["invalid", "conflict"].includes(result.status)
  ) {
    return result?.reason ?? plan.error?.message ?? "未能检查轨迹，请重试。";
  }
  row.error = undefined;
  row.stage = result.status === "duplicate" ? "duplicate" : "ready";
}
