import { Command, Flags } from "@oclif/core";
import { createRequire } from "node:module";
import path from "node:path";
import { spawn } from "node:child_process";

export class SetupChromium extends Command {
  static description = "安装与本包版本匹配的 Chromium，供 PNG 导出使用";
  static flags = {
    "with-deps": Flags.boolean({
      description: "同时安装系统依赖（可能需要系统管理员权限）",
    }),
    "dry-run": Flags.boolean({ description: "显示下载位置，不安装" }),
  };
  async run() {
    const { flags } = await this.parse(SetupChromium);
    const manifest = createRequire(import.meta.url).resolve(
      "playwright/package.json",
    );
    const child = spawn(
      process.execPath,
      [
        path.join(path.dirname(manifest), "cli.js"),
        "install",
        ...(flags["with-deps"] ? ["--with-deps"] : []),
        ...(flags["dry-run"] ? ["--dry-run"] : []),
        "chromium",
      ],
      { stdio: "inherit" },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        process.exitCode = code ?? 2;
        resolve();
      });
    });
  }
}
