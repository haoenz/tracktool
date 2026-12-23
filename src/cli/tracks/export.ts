import { Args, Flags } from "@oclif/core";
import path from "node:path";
import { exclusive } from "../../infrastructure/durable-files.js";
import { BusinessCommand } from "../business-commands.js";
import { exportTrackVersion } from "../../infrastructure/archive/display-export.js";
import { archive, trackDatabase } from "./options.js";

export class TrackExport extends BusinessCommand {
  static description =
    "按固定版本和展示快照导出一个 KML；原字节请使用 archive download";
  static args = { entry: Args.string({ required: true }) };
  static flags = {
    archive,
    version: Flags.string(),
    presentation: Flags.string(),
    "hide-tunnels": Flags.boolean({ description: "隐藏隧道连接线" }),
    output: Flags.string({ char: "o", required: true }),
  };
  async run() {
    const { flags, args } = await this.parse(TrackExport);
    await this.using(flags, async (ctx) => {
      const file = trackDatabase(flags.archive, ctx);

      const raw = exportTrackVersion(file, args.entry, {
        version: flags.version,
        presentation: flags.presentation,
        showTunnels: !flags["hide-tunnels"],
      });
      if (!flags["dry-run"]) exclusive(path.resolve(flags.output), raw);
      this.log(
        JSON.stringify({
          output: path.resolve(flags.output),
          bytes: raw.length,
          dry_run: !!flags["dry-run"],
        }),
      );
    });
  }
}
