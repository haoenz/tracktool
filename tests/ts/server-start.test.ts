import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("reports the occupied address and recovery options when a second server starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "tracktool-start-"));
  const server = createServer();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("缺少端口");
    const result = spawnSync(
      process.execPath,
      [
        resolve("dist/node/server/main.js"),
        "--port",
        String(address.port),
        "--no-browser",
        "--config",
        join(root, "config.json"),
        "--state-dir",
        join(root, "state"),
        "--cache",
        join(root, "cache"),
        "--archive",
        join(root, "archive"),
      ],
      { cwd: root, encoding: "utf8", timeout: 10000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    const { error } = JSON.parse(result.stderr);
    expect(error).toMatchObject({ code: "USER_INPUT", exitCode: 1 });
    expect(error.message).toContain(`127.0.0.1:${address.port} 已被占用`);
    expect(error.message).toContain("--port");
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
