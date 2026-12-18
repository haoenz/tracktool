import { seedLegacyMove } from "./legacy-move.js";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  rawObject,
  transaction,
} from "../../dist/node/infrastructure/archive/database.js";
import {
  deleteEntry,
  previewDeletion,
} from "../../dist/node/infrastructure/archive/deletion.js";
import { exportDisplay } from "../../dist/node/infrastructure/archive/display-export.js";
import { readPackedExport } from "../../dist/node/infrastructure/archive/packed-export.js";
import type { FaultPoint } from "../../dist/node/infrastructure/archive/writer.js";
import {
  ArchiveWriter,
  addEntry,
} from "../../dist/node/infrastructure/archive/writer.js";
import { readZip } from "../../dist/node/infrastructure/archive/zip.js";
import { digest } from "../../dist/node/infrastructure/durable-files.js";
import {
  COMPRESSION_PRESETS,
  EXPORT_FORMATS,
  exportEncoding,
} from "../../dist/node/shared/export-format.js";
const fixture = (n: string) =>
  fileURLToPath(new URL(`./fixtures/m4/${n}`, import.meta.url));
const raw = readFileSync(fixture("2026-10-01 轨迹.kml"));
const dirs: string[] = [];
function tmp() {
  const d = mkdtempSync(path.join(os.tmpdir(), "tracktool-m4-archive-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});
async function initialized() {
  const directory = tmp();
  const writer = new ArchiveWriter();
  await writer.init(directory);
  return { directory, writer, file: path.join(directory, "archive.sqlite3") };
}
async function zipBytes(names: [string, Uint8Array, number?][]) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
    level: 0,
  });
  for (const [name, bytes, mode] of names)
    await writer.add(name, new Uint8ArrayReader(bytes), {
      externalFileAttributes: mode,
      versionMadeBy: 3 * 256 + 20,
    });
  return writer.close();
}
it.each(
  EXPORT_FORMATS.flatMap((format) =>
    COMPRESSION_PRESETS.map((compression) => ({ format, compression })),
  ),
)(
  "publishes a verified $format / $compression snapshot and rolls back failed replacement",
  async (exportOptions) => {
    const { directory, writer, file } = await initialized();
    transaction(file, true, (db) =>
      addEntry(db, "Default/原件.kml", raw, "Default"),
    );
    const output = path.join(directory, exportEncoding(exportOptions).filename);
    await writer.execute({
      kind: "backup",
      database: file,
      output,
      exportOptions,
    });
    expect(writer.status(file)).toMatchObject({
      export_target: output,
      export_fresh: true,
    });
    const names: string[] = [];
    await readPackedExport(
      output,
      (name, bytes) => {
        names.push(name);
        expect(Buffer.from(bytes)).toEqual(
          Buffer.from(
            transaction(file, false, (db) => exportDisplay(db, name)),
          ),
        );
      },
      exportOptions,
    );
    expect(names).toEqual(["Default/原件.kml"]);
    const before = readFileSync(output);
    const status = writer.status(file);
    const failed = new ArchiveWriter(undefined, (point) => {
      if (point === "before-export-commit")
        throw new Error("injected publication failure");
    });
    await expect(
      failed.execute({ kind: "backup", database: file, output, exportOptions }),
    ).rejects.toThrow("injected");
    expect(readFileSync(output)).toEqual(before);
    expect(writer.status(file)).toEqual(status);
    expect(
      readdirSync(directory).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
    const selected = path.join(
      directory,
      `selected${exportEncoding(exportOptions).extension}`,
    );
    await writer.execute({
      kind: "backup",
      database: file,
      output: selected,
      exportOptions,
      entries: ["Default/原件.kml"],
    });
    expect(writer.status(file)).toEqual(status);
  },
);
it.each(["stored", "deflate", "bzip2", "lzma", "zstd"])(
  "imports %s ZIP, preserves all raw bytes and exports a verified roundtrip",
  async (codec) => {
    const d = tmp(),
      w = new ArchiveWriter();
    await w.init(d, fixture(`${codec}.zip`));
    const file = path.join(d, "archive.sqlite3");
    expect(w.status(file)).toMatchObject({
      entries: 2,
      revision: 2,
      pending: 0,
    });
    const original: Record<string, string> = {};
    await readZip(fixture(`${codec}.zip`), (n, b) => {
      original[n] = digest(b);
    });
    const output = path.join(d, "out.zip");
    const result = await w.backup(file, output);
    expect(result.warnings?.some((w) => w.includes("保留原字节"))).toBe(true);
    transaction(file, false, (db) => {
      for (const hash of Object.values(original))
        expect(digest(rawObject(db, hash))).toBe(hash);
      const rows = db
        .prepare(
          "SELECT e.path,v.manifest_status FROM archive_entries e JOIN track_versions v ON v.id=e.current_version_id",
        )
        .all() as { path: string; manifest_status: string }[];
      for (const row of rows)
        if (row.manifest_status === "ready")
          original[row.path] = digest(exportDisplay(db, row.path));
    });
    const roundtrip: Record<string, string> = {};
    await readZip(output, (n, b) => {
      roundtrip[n] = digest(b);
    });
    expect(roundtrip).toEqual(original);
    expect(w.status(file).export_fresh).toBe(true);
  },
);
it.each([
  "../escape.kml",
  "/absolute.kml",
  "a//b.kml",
  "a/./b.kml",
  "a\\b.kml",
  "C:/bad.kml",
  "bad\u0001.kml",
])("rejects unsafe ZIP path %s without publishing database", async (name) => {
  const d = tmp(),
    zip = path.join(d, "bad.zip");
  writeFileSync(zip, await zipBytes([[name, raw]]));
  await expect(
    new ArchiveWriter().init(path.join(d, "dest"), zip),
  ).rejects.toThrow();
  expect(existsSync(path.join(d, "dest/archive.sqlite3"))).toBe(false);
});
it.each(["crc", "symlink", "non-kml", "invalid"])(
  "rejects %s ZIP before publishing",
  async (kind) => {
    const d = tmp(),
      zip = path.join(d, "bad.zip");
    let bytes = Buffer.from(
      await zipBytes([
        ["ok.kml", raw],
        ...(kind === "non-kml"
          ? [["bad.txt", raw] as [string, Uint8Array]]
          : []),
        ...(kind === "symlink"
          ? [["link.kml", raw, 0o120777 << 16] as [string, Uint8Array, number]]
          : []),
      ]),
    );
    if (kind === "crc")
      bytes = Buffer.from(
        bytes.toString("latin1").replace("untouched", "corrupted"),
        "latin1",
      );
    if (kind === "invalid") bytes = Buffer.from("broken");
    writeFileSync(zip, bytes);
    await expect(
      new ArchiveWriter().init(path.join(d, "dest"), zip),
    ).rejects.toThrow();
    expect(existsSync(path.join(d, "dest/archive.sqlite3"))).toBe(false);
  },
);
it("push deduplicates bytes/revisions, retains source files, download refuses overwrite", async () => {
  const { directory: d, writer: w, file } = await initialized();
  const source = path.join(d, "2026-10-01 轨迹.kml");
  writeFileSync(source, raw);
  const input = {
    source,
    category: "Train" as const,
    member: "Train/2026-10/2026-10-01 轨迹.kml",
    sha256: digest(raw),
  };
  await w.push({
    kind: "push",
    database: file,
    entries: [input],
  });
  await w.push({
    kind: "push",
    database: file,
    entries: [input],
  });
  expect(w.status(file)).toMatchObject({ entries: 1, revision: 1 });
  const out = path.join(d, "out");
  mkdirSync(out);
  writeFileSync(path.join(out, path.basename(source)), "occupied");
  await expect(
    w.execute({
      kind: "download",
      database: file,
      name: path.basename(source),
      output: out,
    }),
  ).rejects.toThrow(/拒绝覆盖|overwrite/);
  expect(w.status(file).entries).toBe(1);
  expect(existsSync(source)).toBe(true);
  rmSync(path.join(out, path.basename(source)));
  await w.execute({
    kind: "download",
    database: file,
    name: path.basename(source),
    output: out,
  });
  expect(readFileSync(path.join(out, path.basename(source)))).toEqual(raw);
  expect(w.status(file)).toMatchObject({ entries: 1, revision: 1 });
  const plan = previewDeletion(file, { name: path.basename(source) });
  deleteEntry(file, {
    archive_id: plan.archive_id,
    expected: plan.expected,
    request_key: "remove",
  });
  expect(w.status(file)).toMatchObject({ entries: 0, pending: 0, revision: 2 });
});
it.each(["target-durable", "source-removed"] as FaultPoint[])(
  "recovers a legacy move after interruption at %s",
  async (point) => {
    const { directory: d, file } = await initialized();
    const source = path.join(d, "2026-10-01 原始.kml");
    writeFileSync(source, raw);
    const w = new ArchiveWriter(undefined, (p) => {
      if (p === point) throw new Error("injected");
    });
    seedLegacyMove(file, source);
    await expect(w.recover(file)).rejects.toThrow("injected");
    expect(w.status(file).pending).toBe(1);
    const recovery = new ArchiveWriter();
    expect(await recovery.recover(file)).toBe(1);
    expect(await recovery.recover(file)).toBe(0);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(path.join(d, "Backup", path.basename(source)))).toEqual(
      raw,
    );
    expect(recovery.status(file).entries).toBe(1);
  },
);
it("changed source and symlink recovery targets are never overwritten or removed", async () => {
  const { directory: d, file } = await initialized(),
    source = path.join(d, "a.kml");
  writeFileSync(source, raw);
  seedLegacyMove(file, source);
  writeFileSync(source, "changed");
  const recovery = new ArchiveWriter();
  await expect(recovery.recover(file)).rejects.toThrow("Source changed");
  expect(readFileSync(source, "utf8")).toBe("changed");
  expect(recovery.status(file).pending).toBe(1);
  rmSync(path.join(d, "Backup/a.kml"));
  symlinkSync(source, path.join(d, "Backup/a.kml"));
  await expect(recovery.recover(file)).rejects.toThrow(/拒绝覆盖|overwrite/);
  expect(readFileSync(source, "utf8")).toBe("changed");
});
it.each(["export-published", "before-export-commit"] as FaultPoint[])(
  "failed export at %s restores previous bytes and receipts",
  async (point) => {
    const { directory: d, writer: w, file } = await initialized();
    transaction(file, true, (db) => addEntry(db, "a.kml", raw, "Train"));
    const output = path.join(d, "out.zip");
    await w.backup(file, output);
    const before = readFileSync(output);
    transaction(file, true, (db) => addEntry(db, "b.kml", raw, "Train"));
    await expect(
      new ArchiveWriter(undefined, (p) => {
        if (p === point) throw new Error("injected");
      }).backup(file, output),
    ).rejects.toThrow("injected");
    expect(readFileSync(output)).toEqual(before);
    expect(w.status(file)).toMatchObject({
      revision: 2,
      export_revision: 1,
      export_fresh: false,
    });
  },
);
it.each(["export-published", "before-export-commit"] as FaultPoint[])(
  "failed temporary export at %s preserves permanent backup bytes and metadata",
  async (point) => {
    const { directory, writer, file } = await initialized();
    transaction(file, true, (db) => addEntry(db, "a.kml", raw, "Train"));
    const permanent = path.join(directory, "Archive.zip");
    await writer.backup(file, permanent);
    const before = readFileSync(permanent);
    transaction(file, true, (db) => addEntry(db, "b.kml", raw, "Train"));
    const output = path.join(directory, "temporary", "Archive.zip");
    await expect(
      new ArchiveWriter(undefined, (fault) => {
        if (fault === point) throw new Error("injected");
      }).execute({ kind: "backup", database: file, output, temporary: true }),
    ).rejects.toThrow("injected");
    expect(existsSync(output)).toBe(false);
    expect(readFileSync(permanent)).toEqual(before);
    expect(writer.status(file)).toMatchObject({
      revision: 2,
      export_revision: 1,
      export_fresh: false,
    });
    expect(readdirSync(path.dirname(output))).toEqual([]);
  },
);
it("older export cannot replace a newer receipt for the same target", async () => {
  const { directory: d, file, writer: w } = await initialized();
  transaction(file, true, (db) => addEntry(db, "a.kml", raw, "Train"));
  const output = path.join(d, "out.zip");
  let release!: () => void, ready!: () => void;
  const barrier = new Promise<void>((r) => {
    ready = r;
  });
  const held = new Promise<void>((r) => {
    release = r;
  });
  const old = new ArchiveWriter(undefined, async (p) => {
    if (p === "before-export-publish") {
      ready();
      await held;
    }
  }).backup(file, output);
  await barrier;
  transaction(file, true, (db) => addEntry(db, "b.kml", raw, "Train"));
  await w.backup(file, output);
  const before = readFileSync(output);
  release();
  await expect(old).rejects.toThrow("newer snapshot");
  expect(readFileSync(output)).toEqual(before);
});
it("conflicting paths roll back the whole push and retain every source", async () => {
  const { directory, file, writer } = await initialized();
  transaction(file, true, (db) =>
    addEntry(
      db,
      "conflict.kml",
      Buffer.from(raw.toString().replace("火车", "飞机")),
      null,
    ),
  );
  const first = path.join(directory, "first.kml"),
    second = path.join(directory, "second.kml");
  writeFileSync(first, raw);
  writeFileSync(second, "different");
  await expect(
    writer.push({
      kind: "push",
      database: file,
      entries: [
        {
          source: first,
          category: null,
          member: "new.kml",
          sha256: digest(raw),
        },
        {
          source: second,
          category: null,
          member: "conflict.kml",
          sha256: digest(Buffer.from("different")),
        },
      ],
    }),
  ).rejects.toThrow("冲突");
  expect(writer.status(file)).toMatchObject({
    entries: 1,
    revision: 1,
    pending: 0,
  });
  expect(existsSync(first) && existsSync(second)).toBe(true);
});
it("download preview checks target conflicts without recovery or mutation", async () => {
  const { directory, file, writer } = await initialized();
  transaction(file, true, (db) => addEntry(db, "Train/a.kml", raw, "Train"));
  const before = readFileSync(file);
  await writer.execute({
    kind: "download",
    database: file,
    name: "a",
    output: directory,
    preview: true,
  });
  expect(readFileSync(file)).toEqual(before);
  expect(existsSync(path.join(directory, "a.kml"))).toBe(false);
  writeFileSync(path.join(directory, "a.kml"), "occupied");
  await expect(
    writer.execute({
      kind: "download",
      database: file,
      name: "a",
      output: directory,
      preview: true,
    }),
  ).rejects.toThrow(/拒绝覆盖|overwrite/);
});
it("reads forced ZIP64 and CP437 names; validates directory CRC and duplicate names", async () => {
  const names: string[] = [];
  await readZip(fixture("cp437.zip"), (name) => {
    names.push(name);
  });
  expect(names).toEqual(["café.kml"]);
  const zip64: string[] = [];
  await readZip(fixture("zip64.zip"), (name) => {
    zip64.push(name);
  });
  expect(zip64).toHaveLength(2);
  for (const name of ["duplicate.zip", "directory-crc.zip"])
    await expect(
      new ArchiveWriter().init(tmp(), fixture(name)),
    ).rejects.toThrow();
});

it.each(["push-entry-written", "push-before-commit"] as FaultPoint[])(
  "direct import rolls back all rows and versions on failure at %s",
  async (point) => {
    const { directory, file, writer } = await initialized();
    const source = path.join(directory, "source.kml");
    writeFileSync(source, raw);
    const other = path.join(directory, "other.kml");
    writeFileSync(other, raw.toString().replace("火车", "飞机"));
    const request = {
      kind: "push" as const,
      database: file,
      entries: [source, other].map((source, n) => ({
        source,
        sha256: digest(readFileSync(source)),
        category: null,
        member: `entry-${n}.kml`,
      })),
    };
    const failing = new ArchiveWriter(undefined, (p) => {
      if (p === point) throw new Error("injected");
    });
    await expect(failing.push(request)).rejects.toThrow("injected");
    expect(writer.status(file)).toMatchObject({
      entries: 0,
      revision: 0,
      pending: 0,
    });
    transaction(file, false, (db) => {
      for (const table of ["kml_objects", "track_versions", "track_operations"])
        expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({
          n: 0,
        });
    });
    expect(readFileSync(source)).toEqual(raw);
    expect(existsSync(path.join(directory, "Backup"))).toBe(false);
    await writer.push(request);
    expect(writer.status(file)).toMatchObject({ entries: 2, pending: 0 });
  },
);

it("direct import rejects changed or malformed input without committing earlier entries", async () => {
  const { directory, file, writer } = await initialized();
  const good = path.join(directory, "good.kml"),
    bad = path.join(directory, "bad.kml");
  writeFileSync(good, raw);
  writeFileSync(bad, "<kml>");
  for (const sha256 of [digest(raw), digest(Buffer.from("<kml>"))]) {
    await expect(
      writer.push({
        kind: "push",
        database: file,
        entries: [
          {
            source: good,
            sha256: digest(raw),
            category: null,
            member: "good.kml",
          },
          { source: bad, sha256, category: null, member: "bad.kml" },
        ],
      }),
    ).rejects.toThrow();
    expect(writer.status(file)).toMatchObject({
      entries: 0,
      revision: 0,
      pending: 0,
    });
  }
});

it("validates calendar dates on push and preserves legacy ZIP paths with unknown dates", async () => {
  const { directory, file, writer } = await initialized();
  const input = {
    source: fixture("2026-10-01 轨迹.kml"),
    category: "Default" as const,
    sha256: digest(raw),
    member: "Default/2024-02-29.kml",
  };
  for (const date of ["2026-13-01", "2026-02-29", "2024-04-31"]) {
    await expect(
      writer.push({
        kind: "push",
        database: file,
        entries: [input, { ...input, member: date + ".kml" }],
      }),
    ).rejects.toThrow("日期无效");
  }
  expect(writer.status(file).entries).toBe(0);
  const saved = await writer.push({
    kind: "push",
    database: file,
    entries: [input, input],
  });
  const id = saved.imported!.entries[0]!.id;
  expect(saved.imported?.entries).toEqual([
    { id, created: true },
    {
      id,
      created: false,
      reason: "与本批次的「2024-02-29.kml」重复",
      duplicate: { kind: "batch", filename: "2024-02-29.kml" },
    },
  ]);
  const name = "Default/2026-13-01.kml",
    zip = path.join(directory, "legacy.zip"),
    dest = path.join(directory, "restored");
  writeFileSync(zip, await zipBytes([[name, raw]]));
  await writer.init(dest, zip);
  const entry = transaction(path.join(dest, "archive.sqlite3"), false, (db) =>
    db
      .prepare("SELECT path,filename_date,sha256 FROM active_archive_entries")
      .get(),
  );
  expect(entry).toEqual({
    path: name,
    filename_date: null,
    sha256: digest(raw),
  });
});

it("rolls back an import cancelled at the last pre-commit checkpoint", async () => {
  const { file } = await initialized();
  const cancel = new AbortController();
  const writer = new ArchiveWriter(undefined, (point) => {
    if (point === "push-before-commit") cancel.abort();
  });
  await expect(
    writer.execute(
      {
        kind: "push",
        database: file,
        entries: [
          {
            source: fixture("2026-10-01 轨迹.kml"),
            category: null,
            member: "2024-02-29.kml",
            sha256: digest(raw),
          },
        ],
      },
      cancel.signal,
    ),
  ).rejects.toMatchObject({ code: "CANCELLED" });
  expect(writer.status(file)).toMatchObject({ entries: 0, revision: 0 });
});

it("selected ZIP and collections export only selected entries without marking full exports fresh", async () => {
  const { directory, writer, file } = await initialized();
  const selected = "Default/2026-10-01 selected.kml";
  const excluded = "Default/2026-10-02 excluded.kml";
  transaction(file, true, (db) => {
    addEntry(db, selected, raw, "Default");
    addEntry(db, excluded, raw, "Default");
  });
  const zip = path.join(directory, "selected.zip");
  await writer.execute({
    kind: "backup",
    database: file,
    output: zip,
    entries: [selected],
  });
  const names: string[] = [];
  await readZip(zip, (name) => {
    names.push(name);
  });
  expect(names).toEqual([selected]);
  transaction(file, false, (db) => {
    expect(
      db.prepare("SELECT export_target FROM archive_meta").get(),
    ).toMatchObject({ export_target: null });
  });
  const output = path.join(directory, "selected-collections");
  await writer.execute({
    kind: "rebuild",
    database: file,
    output,
    entries: [selected],
  });
  const content = readFileSync(path.join(output, "Default.kml"), "utf8");
  expect(content).toContain("selected");
  expect(content).not.toContain("excluded");
  await expect(
    writer.execute({
      kind: "backup",
      database: file,
      output: path.join(directory, "missing.zip"),
      entries: ["missing.kml"],
    }),
  ).rejects.toThrow("重新选择");
});

it("rejects misaligned samples during ZIP preflight, ZIP publication and atomic batch push", async () => {
  const { directory, writer, file } = await initialized();
  const broken = Buffer.from(
    `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Placemark><MultiGeometry><LineString><coordinates>0,0 1,1,2</coordinates></LineString><gx:Track><gx:coord>1 1</gx:coord><gx:coord>2 2 3</gx:coord><ExtendedData><Data name="GxTrackExtendedData"><value>0,2;</value></Data></ExtendedData></gx:Track></MultiGeometry></Placemark></kml>`,
  );
  const zip = path.join(directory, "test.zip"),
    target = path.join(directory, "other");
  const inputs: [string, Buffer][] = [
    ["Train/2026-10-01 good.kml", raw],
    ["Train/2026-10-02 bad.kml", broken],
  ];
  writeFileSync(zip, await zipBytes(inputs));
  const error = "bad.kml：第 2 段的两步路扩展记录有 1 条，轨迹点有 2 个";
  for (const preview of [true, false]) {
    await expect(
      writer.execute({ kind: "init", directory: target, zip, preview }),
    ).rejects.toThrow(error);
    expect(existsSync(path.join(target, "archive.sqlite3"))).toBe(false);
    if (preview) expect(existsSync(target)).toBe(false);
  }
  const entries = inputs.map(([member, data]) => {
    const source = path.join(directory, path.basename(member));
    writeFileSync(source, data);
    return { source, member, category: "Train" as const, sha256: digest(data) };
  });
  await expect(
    writer.push({ kind: "push", database: file, entries }),
  ).rejects.toThrow(error);
  expect(writer.status(file)).toMatchObject({ entries: 0, revision: 0 });
  for (const [i, entry] of entries.entries())
    expect(readFileSync(entry.source)).toEqual(inputs[i]![1]);
});
