import type { ImportItem, WorkTask } from "../../shared/work.js";

type Stage =
  | "queued"
  | "uploading"
  | "ready"
  | "reading"
  | "saving"
  | "done"
  | "duplicate"
  | "error"
  | "cancelled"
  | "uncertain";
export type Row = {
  id: string;
  file: File;
  name: string;
  tag?: string;
  detectedTag?: string;
  stage: Stage;
  progress: number;
  path?: string;
  upload?: string;
  reusableUntil?: number;
  finished?: boolean;
  result?: ImportItem;
  error?: string;
};
export const stages: Record<Stage, string> = {
  queued: "等待上传",
  uploading: "正在上传",
  reading: "正在检查轨迹",
  ready: "检查通过",
  saving: "正在保存",
  done: "已导入",
  duplicate: "重复轨迹",
  error: "导入失败",
  cancelled: "已取消",
  uncertain: "导入结果待确认",
};
export const completed = (row: Row) =>
  row.stage === "done" || (row.stage === "duplicate" && row.finished === true);

export function validateFile(row: Row) {
  if (!/\.kml$/i.test(row.file.name)) throw new Error("请选择 KML 文件。");
  if (!/^[^/\\:\x00-\x1f]+\.kml$/i.test(row.name) || row.name.length > 240)
    throw new Error(
      "名称应以 .kml 结尾，不能包含路径分隔符，且不超过 240 个字符。",
    );
  if (row.file.size > 8 * 1024 ** 3)
    throw new Error("文件超过 8 GiB，请拆分后上传。");
}

export function summarizeImport(
  rows: Row[],
  running: boolean,
  applying: boolean,
  taskProgress?: WorkTask["progress"],
) {
  const imported = rows.filter((row) => row.stage === "done");
  const skipped = rows.filter((row) => row.stage === "duplicate").length;
  const failed = rows.filter((row) => row.stage === "error").length;
  const cancelled = rows.filter((row) => row.stage === "cancelled").length;
  const uncertain = rows.filter((row) => row.stage === "uncertain").length;
  const locked = running || uncertain > 0;
  const ready = rows.filter((row) => row.stage === "ready").length;
  const phase = applying
    ? "正在导入"
    : rows.some((row) => row.stage === "queued" || row.stage === "uploading")
      ? "正在上传"
      : "正在检查轨迹";
  const progressText =
    taskProgress && taskProgress.total > 0
      ? ` · ${taskProgress.completed}/${taskProgress.total}`
      : "…";
  const summary = running
    ? `共${rows.length}个文件，${phase}${progressText}`
    : [
        `共${rows.length}个文件`,
        imported.length > 0 && `已导入${imported.length}个`,
        ready > 0 && `待导入${ready}个`,
        skipped > 0 &&
          `${rows.every(completed) ? "跳过重复" : "重复"}${skipped}个`,
        failed > 0 && `待处理${failed}个`,
        cancelled > 0 && `已取消${cancelled}个`,
        uncertain > 0 && `待确认${uncertain}个`,
      ]
        .filter(Boolean)
        .join("，") + "。";
  return { imported, uncertain, locked, ready, summary };
}
