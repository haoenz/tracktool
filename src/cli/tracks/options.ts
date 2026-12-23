import { Flags } from "@oclif/core";
import { databasePath } from "../../infrastructure/archive/database.js";
import type { Context } from "../../services/context.js";

export const archive = Flags.string({
  description: "SQLite 轨迹库；默认使用配置",
});
export const state = Flags.string({
  description: "编辑预览状态目录；与网页共用时指定同一目录",
});

export function trackDatabase(archivePath: string | undefined, ctx: Context) {
  return databasePath(archivePath ?? String(ctx.config.archive_path));
}
