import { Args, Flags } from "@oclif/core";
import {
  operationDetail,
  trackCatalog,
  trackDetail,
  trackHistory,
} from "../../infrastructure/archive/track-reader.js";
import { BusinessCommand } from "../business-commands.js";
import { archive, trackDatabase } from "./options.js";

export class TrackList extends BusinessCommand {
  static description = "列出活动行程及稳定 ID（只读）";
  static flags = {
    archive,
    search: Flags.string({ default: "" }),
    cursor: Flags.integer({ default: 0, min: 0 }),
  };
  async run() {
    const { flags } = await this.parse(TrackList);
    await this.using(flags, async (ctx) => {
      this.log(
        JSON.stringify(
          trackCatalog(
            trackDatabase(flags.archive, ctx),
            flags.search,
            flags.cursor,
          ),
        ),
      );
    });
  }
}
export class TrackShow extends BusinessCommand {
  static description = "读取行程、段和展示设置（只读）";
  static args = { entry: Args.string({ required: true }) };
  static flags = {
    archive,
    version: Flags.string(),
    presentation: Flags.string(),
    cursor: Flags.integer({ default: 0, min: 0 }),
  };
  async run() {
    const { flags, args } = await this.parse(TrackShow);
    await this.using(flags, async (ctx) => {
      this.log(
        JSON.stringify(
          trackDetail(
            trackDatabase(flags.archive, ctx),
            args.entry,
            flags.version,
            flags.presentation,
            flags.cursor,
          ),
        ),
      );
    });
  }
}
export class TrackHistory extends BusinessCommand {
  static description = "读取行程版本和展示快照（只读）";
  static args = { entry: Args.string({ required: true }) };
  static flags = { archive, cursor: Flags.integer({ default: 0, min: 0 }) };
  async run() {
    const { flags, args } = await this.parse(TrackHistory);
    await this.using(flags, async (ctx) => {
      this.log(
        JSON.stringify(
          trackHistory(
            trackDatabase(flags.archive, ctx),
            args.entry,
            flags.cursor,
          ),
        ),
      );
    });
  }
}
export class TrackOperation extends BusinessCommand {
  static description = "读取操作组及恢复所需的完整引用（只读）";
  static args = { operation: Args.string({ required: true }) };
  static flags = { archive };
  async run() {
    const { flags, args } = await this.parse(TrackOperation);
    await this.using(flags, async (ctx) => {
      this.log(
        JSON.stringify(
          operationDetail(trackDatabase(flags.archive, ctx), args.operation),
        ),
      );
    });
  }
}
