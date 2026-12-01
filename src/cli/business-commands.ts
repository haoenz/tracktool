import { Args, Command, Flags } from "@oclif/core";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ArchiveRequest, Category } from "../domain/archive.js";
import { CATEGORIES } from "../domain/archive.js";
import { AppError, errorInfo } from "../domain/errors.js";
import { ArchiveClient } from "../infrastructure/archive/client.js";
import { FileConfigStore } from "../infrastructure/config-store.js";
import {
  LocalKmlFiles,
  expandPaths,
  workspace,
} from "../infrastructure/kml-files.js";
import { resolvePath } from "../infrastructure/paths.js";
import { XmlWorkers } from "../infrastructure/xml/client.js";
import type { Context } from "../services/context.js";
import { createContext } from "../services/context.js";
import { KmlService } from "../services/kml-service.js";
import {
  COMPRESSION_PRESETS,
  EXPORT_FORMATS,
  exportEncoding,
  type ExportOptions,
} from "../shared/export-format.js";
import { Reporter } from "./progress.js";
const common = {
  config: Flags.string({ description: "配置文件路径" }),
  "dry-run": Flags.boolean({ description: "预演，不写文件或访问付费 API" }),
  verbose: Flags.boolean({
    char: "v",
    description: "详细日志；-vv 显示调试日志",
  }),
  quiet: Flags.boolean({ char: "q", description: "只显示警告与错误" }),
};
const archive = Flags.string({ description: "归档目录或 SQLite 文件" });
const category = () =>
  Flags.string({
    options: CATEGORIES,
    description: "轨迹分类",
    completion: { options: async () => CATEGORIES },
  });
const paths = Args.string({
  required: true,
  multiple: true,
  description: "KML 路径，支持最后一级通配符",
});
export type CommonFlags = {
  config?: string;
  "dry-run": boolean;
  verbose: boolean;
  quiet: boolean;
};
export abstract class BusinessCommand extends Command {
  static baseFlags = common;
  async using(
    flags: CommonFlags,
    run: (ctx: Context, service: KmlService) => Promise<void>,
  ): Promise<void> {
    const xml = new XmlWorkers(),
      archive = new ArchiveClient(),
      abort = new AbortController();
    let reporter: Reporter | undefined;
    const cancel = () => abort.abort();
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      const config = await new FileConfigStore({ path: flags.config }).load();
      const verbosity = process.argv
        .slice(2)
        .reduce(
          (sum, a) =>
            sum + (a === "--verbose" ? 1 : /^-v+$/.test(a) ? a.length - 1 : 0),
          0,
        );
      reporter = new Reporter(String(config.log_level), verbosity, flags.quiet);
      const ctx = createContext({
        config,
        mode: flags["dry-run"] ? "plan" : "apply",
        signal: abort.signal,
        report: reporter.report,
        xml,
      });
      if (verbosity >= 2)
        ctx.report({
          type: "log",
          level: "DEBUG",
          message: `${this.id} (${ctx.mode})`,
        });
      await run(ctx, new KmlService(new LocalKmlFiles(), xml, archive));
    } catch (error) {
      reporter?.close();
      const info = errorInfo(error);
      process.stderr.write(`${JSON.stringify({ error: info })}\n`);
      process.exitCode = info.exitCode;
    } finally {
      reporter?.close();
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
      await archive.close();
      await xml.close();
    }
  }
}
class ArchiveInit extends BusinessCommand {
  static description = "创建 SQLite 归档";
  static args = {
    directory: Args.string({
      description: "轨迹库文件或归档目录（默认 archive_path）",
    }),
  };
  async run() {
    const { args, flags } = await this.parse(ArchiveInit);
    await this.using(flags, async (ctx, s) => {
      const directory = args.directory || String(ctx.config.archive_path || "");
      if (!directory)
        throw new AppError(
          "USER_INPUT",
          "Provide directory or configure archive_path",
        );
      await s.archiveOperation(ctx, {
        kind: "init",
        directory: resolvePath(directory),
      });
    });
  }
}
class ArchiveImport extends BusinessCommand {
  static description = "显式导入 ZIP，保留每个 KML 的原字节";
  static args = {
    source: Args.string({ required: true }),
    directory: Args.string({ required: true }),
  };
  async run() {
    const { args, flags } = await this.parse(ArchiveImport);
    await this.using(flags, async (ctx, s) => {
      await s.archiveOperation(ctx, {
        kind: "init",
        directory: resolvePath(args.directory),
        zip: resolvePath(args.source),
      });
    });
  }
}
function archiveCommand(
  kind: "status" | "backup" | "full-backup" | "recover" | "rebuild",
) {
  return class extends BusinessCommand {
    static description = {
      status: "查看归档修订、导出与待恢复状态",
      backup: "从一致快照导出当前展示 KML 压缩包（不含隐藏段和历史）",
      "full-backup": "完整备份 SQLite：原件、版本、展示设置、来源及项目",
      recover: "恢复中断的文件操作",
      rebuild: "重新生成按年月分组和单地标的聚合 KML",
    }[kind];
    static flags = {
      ...(kind === "backup"
        ? {
            format: Flags.string({
              options: [...EXPORT_FORMATS],
              default: "zip-deflate",
              description: "压缩包格式",
            }),
            compression: Flags.string({
              options: [...COMPRESSION_PRESETS],
              default: "extreme",
              description: "压缩程度：store 仅打包、normal 正常、extreme 极致",
            }),
          }
        : {}),
      archive,
      ...(kind === "backup" || kind === "full-backup"
        ? {
            output: Flags.string({
              description:
                kind === "backup" ? "输出压缩包路径" : "新的 .sqlite3 备份路径",
              required: kind === "full-backup",
            }),
          }
        : {}),
    };
    async run() {
      const { flags } = await this.parse(this.ctor);
      await this.using(flags as unknown as CommonFlags, async (ctx, s) => {
        const w = workspace(ctx.config, flags.archive as string | undefined);
        const exportOptions: ExportOptions =
          kind === "backup"
            ? {
                format: flags.format as ExportOptions["format"],
                compression: flags.compression as ExportOptions["compression"],
              }
            : {};
        const request: ArchiveRequest =
          kind === "backup" || kind === "full-backup"
            ? {
                kind,
                ...(kind === "backup" ? { exportOptions } : {}),
                database: w.database,
                output: flags.output
                  ? resolvePath(flags.output as string)
                  : exportOptions.format === "tar-xz"
                    ? path.join(
                        w.directory,
                        exportEncoding(exportOptions).filename,
                      )
                    : w.bundle,
              }
            : kind === "rebuild"
              ? { kind, database: w.database, output: w.directory }
              : { kind, database: w.database };
        const result = await s.archiveOperation(ctx, request);
        if (result.status) this.log(JSON.stringify(result.status, null, 2));
      });
    }
  };
}
class ArchiveRestoreBackup extends BusinessCommand {
  static description = "将完整 SQLite 备份恢复到新目录或空目录";
  static args = {
    source: Args.string({ required: true }),
    directory: Args.string({ required: true }),
  };
  async run() {
    const { args, flags } = await this.parse(ArchiveRestoreBackup);
    await this.using(flags, async (ctx, s) => {
      await s.archiveOperation(ctx, {
        kind: "restore-backup",
        backup: resolvePath(args.source),
        directory: resolvePath(args.directory),
      });
    });
  }
}
class Push extends BusinessCommand {
  static description = "整批校验并入库，保留源文件";
  static args = { paths };
  static flags = {
    type: category(),
    archive,
    keep: Flags.boolean({ description: "保留源文件（默认行为）" }),
  };
  async run() {
    const { args, flags } = await this.parse(Push);
    await this.using(flags, async (ctx, s) => {
      const w = workspace(ctx.config, flags.archive);
      const result = await s.push(
        ctx,
        expandPaths(args.paths),
        w.database,
        flags.type as Category | undefined,
      );
      process.exitCode = result.exitCode;
    });
  }
}
class Download extends BusinessCommand {
  static description = "下载当前或指定历史版本的 KML 原字节，不修改数据库";
  static args = {
    name: Args.string({ description: "完整成员路径、文件名或 stem" }),
  };
  static flags = {
    type: category(),
    archive,
    "entry-id": Flags.string(),
    version: Flags.string({ description: "该条目的历史版本 ID" }),
    output: Flags.string({
      char: "o",
      description: "下载目标目录，默认当前目录",
    }),
  };
  async run() {
    const { args, flags } = await this.parse(Download);
    await this.using(flags, async (ctx, s) => {
      const w = workspace(ctx.config, flags.archive);
      await s.archiveOperation(ctx, {
        kind: "download",
        database: w.database,
        name: args.name,
        entry_id: flags["entry-id"],
        category: flags.type as Category | undefined,
        version_id: flags.version,
        output: resolvePath(flags.output ?? process.cwd()),
      });
    });
  }
}
class DeleteTrack extends BusinessCommand {
  static description = "删除轨迹及其全部历史；--dry-run 查看范围与依赖";
  static args = {
    name: Args.string({ description: "完整成员路径、文件名或 stem" }),
  };
  static flags = { type: category(), archive, "entry-id": Flags.string() };
  async run() {
    const { args, flags } = await this.parse(DeleteTrack);
    await this.using(flags, async (ctx, s) => {
      const w = workspace(ctx.config, flags.archive);
      const result = await s.archiveOperation(ctx, {
        kind: "delete-preview",
        database: w.database,
        name: args.name,
        entry_id: flags["entry-id"],
        category: flags.type as Category | undefined,
      });
      const preview = result.deletion_preview!;
      if (ctx.mode === "plan") {
        this.log(JSON.stringify(preview, null, 2));
        return;
      }
      await s.archiveOperation(ctx, {
        kind: "delete",
        database: w.database,
        request: {
          archive_id: preview.archive_id,
          expected: preview.expected,
          request_key: randomUUID(),
        },
      });
    });
  }
}
export const BUSINESS_COMMANDS: Record<string, Command.Class> = {
  "archive:init": ArchiveInit,
  "archive:import-zip": ArchiveImport,
  "archive:status": archiveCommand("status"),
  "archive:backup": archiveCommand("backup"),
  "archive:full-backup": archiveCommand("full-backup"),
  "archive:restore-backup": ArchiveRestoreBackup,
  "archive:recover": archiveCommand("recover"),
  "archive:rebuild": archiveCommand("rebuild"),
  "kml:push": Push,
  "kml:download": Download,
  "kml:delete": DeleteTrack,
};
