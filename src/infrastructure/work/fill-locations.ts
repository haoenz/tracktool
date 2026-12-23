import { AppError } from "../../domain/errors.js";
import type { TaskEvent } from "../../shared/contracts.js";
import type { ImportLocations } from "../../shared/work.js";
import { readTransaction } from "../archive/database.js";
import { archiveId } from "../archive/versions.js";
import { fillEndpointLocations } from "../archive/endpoint-locations.js";
import { GoogleGeocode } from "../geocode.js";
import type { WorkFiles } from "../work-files.js";
import type { XmlWorkers } from "../xml/client.js";

export async function fillImportedLocations(
  files: WorkFiles,
  database: string,
  locations: ImportLocations,
  xml: XmlWorkers,
  key: string,
  signal: AbortSignal,
  report: (event: TaskEvent) => void,
) {
  const file = await files.resolve(database);
  if (readTransaction(file, archiveId) !== locations.archiveId)
    throw new AppError("USER_INPUT", "入库轨迹库已切换，无法补全行政区");
  const entries = locations.entryIds;
  report({
    type: "log",
    level: "INFO",
    message: `正在补全 ${entries.length} 条轨迹的起终点行政区`,
  });
  if (!key) {
    report({
      type: "log",
      level: "WARNING",
      message: "未配置 Google API key，已跳过起终点行政区补全",
    });
    return;
  }
  const summary = await fillEndpointLocations(
    file,
    xml,
    new GoogleGeocode(),
    key,
    signal,
    {
      entries,
      onProgress: (value) => {
        if (typeof value.error === "string")
          report({
            type: "log",
            level: "WARNING",
            message: `起终点行政区补全失败：${value.error}`,
          });
      },
    },
  );
  report({
    type: "log",
    level: "INFO",
    message: `起终点行政区补全完成：保存 ${summary.saved} 个端点，复用 ${summary.reused} 个，失败 ${summary.failed} 条轨迹`,
  });
  if (summary.failed)
    throw new AppError(
      "PARTIAL",
      `有 ${summary.failed} 条轨迹的行政区未能补全，可重试补全任务`,
    );
  return summary;
}
