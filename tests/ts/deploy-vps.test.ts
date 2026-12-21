import { execFile, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { createApp } from "../../dist/node/server/app.js";
import { FileConfigStore } from "../../dist/node/infrastructure/config-store.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(schema: number, state = "active") {
  const root = mkdtempSync(path.join(os.tmpdir(), "tracktool-vps-"));
  roots.push(root);
  const archive = path.join(root, "data/archive");
  const source = path.join(archive, "archive.sqlite3");
  const release = path.join(root, "releases/new");
  const old = path.join(root, "releases/old");
  const envfile = path.join(root, "service.env");
  const current = path.join(root, "current");
  for (const dir of [
    archive,
    old,
    release + "/node_modules",
    release + "/scripts",
  ])
    mkdirSync(dir, { recursive: true });
  symlinkSync(old, current);
  symlinkSync(process.cwd(), release + "/node_modules/tracktool");
  writeFileSync(release + "/package.json", '{"type":"module"}');
  copyFileSync(
    "scripts/upgrade-archive-schema10.ts",
    release + "/scripts/upgrade-archive-schema10.ts",
  );
  writeFileSync(envfile, `TRACKTOOL_ARCHIVE=${archive}\nOTHER=keep\n`);
  copyFileSync("tests/ts/fixtures/maps/archive.sqlite3", source);
  const db = new Database(source);
  db.pragma(`user_version=${schema}`);
  const meta = db
    .prepare("SELECT archive_id, revision FROM archive_meta")
    .get() as { archive_id: string; revision: number };
  db.close();

  // Exercise the real activation and migration with isolated service state.
  function deploy(failure = "") {
    return spawnSync(
      "bash",
      [
        "-c",
        `
      source scripts/release/activate-vps.sh
      home=$1 base=$1 envfile=$1/service.env release=$1/releases/new
      mode=--publish target=11 running=$2 failure=$3
      systemctl() {
        echo "$*" >> "$home/events"
        case "$*" in
          "is-active tracktool") echo "$running" ;;
          "stop tracktool") running=inactive ;;
          "start tracktool-backup") [[ $failure != backup ]] ;;
          "start tracktool") running=active ;;
          *) [[ $running == active ]] ;;
        esac
      }
      as_app() {
        if [[ $2 == scripts/release/check-vps.mjs ]]; then
          [[ $failure != health ]]
        else
          "$@"
        fi
      }
      cd "$release"
      inspect_vps
      activate_vps
    `,
        "test",
        root,
        state,
        failure,
      ],
      { encoding: "utf8" },
    );
  }
  return {
    root,
    archive,
    source,
    release,
    old,
    current,
    envfile,
    deploy,
    meta,
  };
}

it("upgrades a stopped VPS copy and leaves its source and other settings intact", () => {
  const f = fixture(10, "inactive");
  const before = readFileSync(f.source);
  const result = f.deploy();
  expect(result.status, result.stderr).toBe(0);
  const next = f.root + "/data/archive11-new";
  expect(readlinkSync(f.current)).toBe(f.release);
  expect(readFileSync(f.envfile, "utf8")).toBe(
    `TRACKTOOL_ARCHIVE=${next}\nOTHER=keep\n`,
  );
  expect(readFileSync(f.source)).toEqual(before);
  const db = new Database(next + "/archive.sqlite3", { readonly: true });
  try {
    expect(db.pragma("user_version", { simple: true })).toBe(11);
    expect(
      db.prepare("SELECT archive_id, revision FROM archive_meta").get(),
    ).toEqual(f.meta);
  } finally {
    db.close();
  }
});

it("keeps the production path when the committed WAL already has the target schema", () => {
  const f = fixture(10);
  const db = new Database(f.source);
  try {
    db.pragma("journal_mode=WAL");
    db.pragma("user_version=11");
    expect(readFileSync(f.source).readUInt32BE(60)).toBe(10);
    const result = f.deploy();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(f.envfile, "utf8")).toContain(f.archive + "\n");
  } finally {
    db.close();
  }
});

it.each(["backup", "health"])(
  "restores the old deployment on %s failure",
  (failure) => {
    const f = fixture(10);
    const result = f.deploy(failure);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("正在恢复");
    expect(readlinkSync(f.current)).toBe(f.old);
    expect(readFileSync(f.envfile, "utf8")).toContain(f.archive + "\n");
    expect(readFileSync(f.root + "/events", "utf8")).toMatch(
      /start tracktool\n$/,
    );
  },
);

it("refuses to downgrade before stopping the server", () => {
  const f = fixture(12);
  const result = f.deploy();
  expect(result.stderr).toContain("没有从 schema 12 到 11");
  expect(readFileSync(f.root + "/events", "utf8")).not.toContain("stop");
});

it("checks the configured archive and its identity through the running HTTP server", async () => {
  const f = fixture(11);
  const app = await createApp({
    configStore: new FileConfigStore({ path: f.root + "/config.json" }),
    work: { stateDir: f.root + "/state", roots: [f.root], archive: f.archive },
    maps: { cache: f.root + "/cache", initialArchive: f.archive },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const check = (id: string) =>
      promisify(execFile)(
        process.execPath,
        [
          "scripts/release/check-vps.mjs",
          f.archive,
          id,
          String(f.meta.revision),
          new URL(address).port,
        ],
        { timeout: 8000 },
      );
    await expect(check(f.meta.archive_id)).resolves.toMatchObject({
      stdout: expect.stringContaining("已验证 VPS 主库"),
    });
    await expect(check("wrong")).rejects.toThrow("归档身份");
  } finally {
    await app.close();
  }
});

it("only contacts the SSH alias from the private deployment file", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tracktool-deploy-host-"));
  roots.push(root);
  mkdirSync(root + "/deploy/local", { recursive: true });
  symlinkSync(path.resolve("scripts"), root + "/scripts");
  symlinkSync(path.resolve("src"), root + "/src");
  writeFileSync(root + "/ssh", '#!/bin/bash\necho "ssh $*"\n', { mode: 0o700 });
  const config = root + "/deploy/local/ssh-host";
  const status = () =>
    spawnSync("bash", [root + "/scripts/release/deploy-vps.sh", "--status"], {
      env: { ...process.env, PATH: root + ":" + process.env.PATH },
      encoding: "utf8",
    });
  expect(status().stderr).toContain("请在 deploy/local/ssh-host");
  for (const value of ["", "-V", "host1\nhost2", "host --flag"]) {
    writeFileSync(config, value);
    const result = status();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  }
  writeFileSync(config, "example-vps\n");
  const result = status();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    "ssh -o BatchMode=yes example-vps bash -s -- check --status",
  );
});
