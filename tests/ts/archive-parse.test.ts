import { afterEach, expect, it } from "vitest";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ArchiveWriter } from "../../dist/node/infrastructure/archive/writer.js";
import { digest } from "../../dist/node/infrastructure/durable-files.js";
import { xmlStats } from "../../dist/node/infrastructure/xml/document.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/m4/${name}`, import.meta.url));
const dirs: string[] = [];
function tmp() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "tracktool-parse-"));
  dirs.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of dirs)
    rmSync(directory, { recursive: true, force: true });
  dirs.length = 0;
});

it("skips parsing and publication for identical content under a different name", async () => {
  const directory = tmp(),
    database = path.join(directory, "archive.sqlite3"),
    writer = new ArchiveWriter();
  await writer.init(directory);
  const raw = readFileSync(fixture("2026-10-01 轨迹.kml")),
    first = path.join(directory, "first.kml"),
    second = path.join(directory, "second.kml");
  copyFileSync(fixture("2026-10-01 轨迹.kml"), first);
  copyFileSync(fixture("2026-10-01 轨迹.kml"), second);
  const sha256 = digest(raw);
  xmlStats.parses = 0;
  await writer.push({
    kind: "push",
    database,
    entries: [
      {
        source: first,
        category: "Default",
        member: "Default/2026-10/2026-10-01 轨迹.kml",
        sha256,
      },
    ],
  });
  expect(xmlStats.parses).toBe(1);

  await writer.push({
    kind: "push",
    database,
    entries: [
      {
        source: second,
        category: "Default",
        member: "Default/2026-10/2026-10-01 副本.kml",
        sha256,
      },
    ],
  });
  expect(xmlStats.parses).toBe(1);
  expect(writer.status(database)).toMatchObject({ entries: 1, revision: 1 });
});

it("only parses deep matches for an occupied path and keeps changed bytes with other names", async () => {
  const directory = tmp(),
    database = path.join(directory, "archive.sqlite3"),
    writer = new ArchiveWriter();
  await writer.init(directory);
  const source = path.join(directory, "source.kml");
  const raw = readFileSync(fixture("2026-10-01 轨迹.kml"), "utf8");
  const input = (member: string) => ({
    source,
    member,
    category: null,
    sha256: digest(readFileSync(source)),
  });
  const member = "Default/source.kml";
  writeFileSync(source, raw);
  await writer.push({ kind: "push", database, entries: [input(member)] });
  const before = writer.status(database);
  writeFileSync(source, raw.replace("中文轨迹", "新导出"));
  const request = { kind: "push" as const, database, entries: [input(member)] };
  xmlStats.parses = 0;
  expect(
    (
      await writer.push({
        ...request,
        preview: true,
        entries: [input("Default/other.kml")],
      })
    ).count,
  ).toBe(1);
  expect(xmlStats.parses).toBe(0);
  const skipped = await writer.push(request);
  expect(skipped.imported?.entries).toMatchObject([
    { created: false, duplicate: { kind: "current", version: 1 } },
  ]);
  expect(xmlStats.parses).toBe(2);
  expect(writer.status(database)).toEqual(before);
  writeFileSync(source, raw);
  await expect(writer.push(request)).rejects.toThrow("Source changed");
  expect(writer.status(database)).toEqual(before);
});
