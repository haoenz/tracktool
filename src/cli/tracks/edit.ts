import { Args, Flags } from "@oclif/core";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import { readTransaction } from "../../infrastructure/archive/database.js";
import { EditPreviews } from "../../infrastructure/archive/edit-previews.js";
import { archiveId } from "../../infrastructure/archive/versions.js";
import { userStateDir } from "../../infrastructure/paths.js";
import { EditRequestSchema } from "../../shared/track-edit.js";
import { BusinessCommand } from "../business-commands.js";
import { archive, state, trackDatabase } from "./options.js";

function stateFile(stateDir: string | undefined) {
  return path.join(stateDir ?? userStateDir(), "tasks.sqlite3");
}
export class TrackPreview extends BusinessCommand {
  static description = "从明确的 JSON 请求创建轨迹编辑预览；不改轨迹库";
  static args = {
    request: Args.string({
      required: true,
      description: "编辑请求 JSON 文件（与网页契约相同）",
    }),
  };
  static flags = { archive, "state-dir": state };
  async run() {
    const { flags, args } = await this.parse(TrackPreview);
    await this.using(flags, async (ctx) => {
      if (statSync(args.request).size > 2 * 1024 * 1024)
        throw new AppError("USER_INPUT", "请求文件超过 2 MiB");
      const parsed = EditRequestSchema.safeParse(
        JSON.parse(readFileSync(args.request, "utf8")),
      );
      if (!parsed.success)
        throw new AppError(
          "USER_INPUT",
          parsed.error.issues.map((i) => i.message).join("；"),
        );
      const request = parsed.data,
        id = randomUUID();
      const store = new EditPreviews(
        flags["dry-run"] ? ":memory:" : stateFile(flags["state-dir"]),
      );
      try {
        const preview = await store.create(
          trackDatabase(flags.archive, ctx),
          id,
          request,
          ctx.signal,
        );
        this.log(JSON.stringify({ ...preview, persisted: !flags["dry-run"] }));
      } finally {
        await store.close();
      }
    });
  }
}
export class TrackApply extends BusinessCommand {
  static description = "按预览 ID 和哈希原子应用；同一请求键可安全重试";
  static args = { preview: Args.string({ required: true }) };
  static flags = {
    archive,
    "state-dir": state,
    sha: Flags.string({ required: true, description: "预览清单 SHA-256" }),
    "request-key": Flags.string({
      description: "重试保持相同的键，默认 apply:<预览 ID>",
    }),
  };
  async run() {
    const { flags, args } = await this.parse(TrackApply);
    await this.using(flags, async (ctx) => {
      const file = trackDatabase(flags.archive, ctx),
        store = new EditPreviews(
          stateFile(flags["state-dir"]),
          undefined,
          flags["dry-run"],
        );
      try {
        if (flags["dry-run"]) {
          const p = store.get(file, args.preview);
          if (p.operation.kind === "compose")
            throw new AppError("USER_INPUT", "不支持组合已有片段");
          if (p.preview_sha256 !== flags.sha)
            throw new AppError("USER_INPUT", "预览哈希不匹配");
          this.log(JSON.stringify({ would_apply: p }));
          return;
        }
        const id = readTransaction(file, archiveId);
        this.log(
          JSON.stringify(
            store.apply(
              file,
              {
                schema: 1,
                archive_id: id,
                preview_id: args.preview,
                preview_sha256: flags.sha,
                request_key: flags["request-key"] ?? `apply:${args.preview}`,
              },
              ctx.signal,
            ),
          ),
        );
      } finally {
        await store.close();
      }
    });
  }
}
