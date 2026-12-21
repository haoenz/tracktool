import Database from "better-sqlite3";
import { AppError } from "../../dist/node/domain/errors.js";
import {
  collectionSizes,
  rebuild,
} from "../../dist/node/infrastructure/archive/collections.js";
import { seedLegacySamples } from "./legacy-samples.js";
import { it, expect, afterEach } from "vitest";
import type { XmlElement } from "libxml2-wasm";
import { rdpSamples } from "../../dist/node/domain/rdp.js";
import { simplifyTrack } from "../../dist/node/infrastructure/xml/simplify-track.js";
import { readTrackData } from "../../dist/node/infrastructure/xml/trackdata.js";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  ArchiveWriter,
  addEntry,
} from "../../dist/node/infrastructure/archive/writer.js";
import { ArchiveClient } from "../../dist/node/infrastructure/archive/client.js";
import { ArchiveStore } from "../../dist/node/infrastructure/archive/store.js";
import {
  readTransaction,
  transaction,
} from "../../dist/node/infrastructure/archive/database.js";
import {
  VersionStore,
  archiveId,
} from "../../dist/node/infrastructure/archive/versions.js";
import { trackDetail } from "../../dist/node/infrastructure/archive/track-reader.js";
import {
  resolveTrack,
  readPresentation,
  displayed,
} from "../../dist/node/infrastructure/archive/presentation.js";
import { exportDisplay } from "../../dist/node/infrastructure/archive/display-export.js";
import { exportEncoding } from "../../dist/node/shared/export-format.js";
import { readPackedExport } from "../../dist/node/infrastructure/archive/packed-export.js";
import { readZip } from "../../dist/node/infrastructure/archive/zip.js";
import {
  namespaces,
  withDocument,
} from "../../dist/node/infrastructure/xml/document.js";
import { XmlWorkers } from "../../dist/node/infrastructure/xml/client.js";
import { EditPreviews } from "../../dist/node/infrastructure/archive/edit-previews.js";
import { buildOverview } from "../../dist/node/infrastructure/overview/build.js";
import {
  fingerprint,
  readStamp,
  readObject,
  objectPath,
} from "../../dist/node/infrastructure/overview/files.js";
import type {
  Presentation,
  VersionRef,
} from "../../dist/node/shared/track-edit.js";

const raw = Buffer.from(
  '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><name>mixed</name><Style id="line"><LineStyle><color>ff00ff00</color></LineStyle></Style><Placemark><styleUrl>#line</styleUrl><gx:Track><when>2026-10-14T00:00:00.000001Z</when><when>2026-10-14T00:01:00Z</when><gx:coord>120 30 8</gx:coord><gx:coord>120.01 30 9</gx:coord><gx:ExtendedData><gx:SimpleArrayData name="speed"><gx:value>1</gx:value><gx:value>2</gx:value></gx:SimpleArrayData></gx:ExtendedData></gx:Track></Placemark><Placemark><LineString><coordinates>120.02,30 120.03,30</coordinates></LineString></Placemark><Placemark><LineString><coordinates>120.04,30 120.05,30</coordinates></LineString></Placemark></Document></kml>',
);
const reference = (e: VersionRef) => ({
  entry_id: e.entry_id,
  version_id: e.version_id,
  presentation_id: e.presentation_id,
  generation: e.generation,
  sha256: e.sha256,
});
const clean: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});
async function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tracktool-p4-"));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const writer = new ArchiveWriter();
  await writer.init(dir);
  const file = path.join(dir, "archive.sqlite3"),
    name = "Default/2026-10-14 mixed.kml";
  const id = transaction(
    file,
    true,
    (db) => addEntry(db, name, raw, "Default").id,
  );
  const client = new ArchiveClient();
  clean.push(() => client.close());
  const xml = new XmlWorkers(1, 0);
  clean.push(() => xml.close());
  const store = new ArchiveStore(xml),
    versions = new VersionStore(file);
  const ref = () =>
    readTransaction(file, (db) => resolveTrack(db, { entry: name }));
  const set = (settings: Presentation) =>
    versions.publish({
      archive_id: readTransaction(file, archiveId),
      request_key: randomUUID(),
      kind: "presentation",
      algorithm_version: "test",
      params: {},
      inputs: [versions.current(id)],
      outputs: [{ kind: "presentation", entry_id: id, settings }],
    });
  const initial = trackDetail(file, id).settings;
  set({
    ...initial,
    gaps: initial.order
      .slice(1)
      .map((to, i) => ({ from: initial.order[i]!, to, reason: "tunnel" })),
  });
  return {
    dir,
    file,
    name,
    id,
    writer,
    client,
    xml,
    store,
    versions,
    ref,
    set,
    display: async (entry = name) => {
      const { data } = await store.readTrackData(file, entry);
      return readTransaction(file, (db) => {
        const presentation = readPresentation(db, resolveTrack(db, { entry }));
        return displayed(
          data,
          presentation.segments,
          presentation.settings,
        ).geojson();
      });
    },
  };
}
const lines = (track: {
  features: { geometry: { type: string; coordinates: unknown } }[];
}) =>
  track.features
    .filter((f) => f.geometry.type === "MultiLineString")
    .flatMap((f) => f.geometry.coordinates as number[][][]);
const meta = (file: string) =>
  readTransaction(
    file,
    (db) =>
      db
        .prepare("SELECT revision,storage_revision FROM archive_meta")
        .get() as { revision: number; storage_revision: number },
  );

it("uses presentation snapshots with a warm raw index and never bypasses ignored middle segments", async () => {
  const f = await fixture();
  expect(lines(await f.display())).toHaveLength(5);
  const xmlCount = f.store.stats.xml,
    sha = f.ref().sha256;
  const d = trackDetail(f.file, f.id),
    settings = { ...d.settings, ignored: [d.settings.order[1]!] };
  f.set(settings);
  expect(lines(await f.display())).toHaveLength(2);
  settings.gaps = [
    {
      from: settings.order[0]!,
      to: settings.order[2]!,
      reason: "tunnel" as const,
    },
  ];
  f.set(settings);
  expect(lines(await f.display())).toHaveLength(3);
  expect(f.store.stats.xml).toBe(xmlCount);
  expect(f.ref().sha256).toBe(sha);
  expect(Buffer.from(f.store.readBytes(f.file, f.name))).toEqual(raw);
});
it("exports mixed geometry losslessly and reimports generated edges without inventing sample segments", async () => {
  const f = await fixture(),
    d = trackDetail(f.file, f.id);
  const settings = {
    ...d.settings,
    ignored: [d.settings.order[1]!],
    gaps: [
      {
        from: d.settings.order[0]!,
        to: d.settings.order[2]!,
        reason: "tunnel" as const,
      },
    ],
  };
  f.set(settings);
  const exported = readTransaction(f.file, (db) => exportDisplay(db, f.name)),
    text = Buffer.from(exported).toString();
  expect(text).toContain("2026-10-14T00:00:00.000001Z");
  expect(text).toContain("SimpleArrayData");
  expect(text).toContain("ff00ff00");
  expect(text).not.toContain("120.02,30 120.03,30");
  expect(text).toContain("connection");
  expect(
    Buffer.from(readTransaction(f.file, (db) => exportDisplay(db, f.name))),
  ).toEqual(Buffer.from(exported));
  const name = "Default/2026-10-15 reimport.kml",
    id = transaction(
      f.file,
      true,
      (db) => addEntry(db, name, exported, "Default").id,
    );
  expect(trackDetail(f.file, id).segments).toHaveLength(2);
  const first = await f.display(),
    second = await f.display(name);
  expect(lines(second)).toEqual(lines(first));
  const again = readTransaction(f.file, (db) => exportDisplay(db, name));
  const imported = (
    await f.xml.run(again, { kind: "tracks", source: "roundtrip" })
  ).tracks!;
  expect(imported.tracks.flatMap((t) => t.segments)).toHaveLength(2);
  const edits = new EditPreviews(path.join(f.dir, "tasks.sqlite3"));
  clean.push(() => edits.close());
  const current = trackDetail(f.file, id),
    preview = await edits.create(f.file, randomUUID(), {
      schema: 1,
      archive_id: current.archive_id,
      target: reference(current.entry),
      sources: [],
      operation: {
        kind: "draw",
        after_segment_id: current.settings.order[0]!,
        coordinates: [
          [120.01, 30],
          [120.04, 30],
        ],
      },
    });
  expect(preview.outputs[0]!.segments).toHaveLength(3);
});
it("roundtrips all-ignored empty presentation and rejects dangling export metadata", async () => {
  const f = await fixture(),
    d = trackDetail(f.file, f.id);
  f.set({ ...d.settings, ignored: d.settings.order });
  const out = readTransaction(f.file, (db) => exportDisplay(db, f.name));
  expect(
    (await f.xml.run(out, { kind: "tracks", source: "empty" })).tracks!.tracks,
  ).toHaveLength(0);
  const id = transaction(
    f.file,
    true,
    (db) => addEntry(db, "Default/empty.kml", out, "Default").id,
  );
  expect(trackDetail(f.file, id).segments).toHaveLength(0);
  f.set(d.settings);
  const populated = readTransaction(f.file, (db) => exportDisplay(db, f.name));
  const invalid = Buffer.from(
    Buffer.from(populated)
      .toString()
      .replace(
        /&quot;xml_id&quot;:&quot;[^&]+/,
        "&quot;xml_id&quot;:&quot;missing",
      ),
  );
  // XML text uses plain JSON quotes; mutate its metadata only.
  const broken = Buffer.from(
    invalid.toString().replace(/"xml_id":"[^"]+"/, '"xml_id":"missing"'),
  );
  await expect(
    f.xml.run(broken, { kind: "tracks", source: "broken" }),
  ).rejects.toThrow(/缺失/);
});
it("ZIP and both collection layouts use current display and preserve timed geometry", async () => {
  const f = await fixture(),
    d = trackDetail(f.file, f.id);
  f.set({ ...d.settings, ignored: [d.settings.order[1]!] });
  const zip = path.join(f.dir, "display.zip");
  await f.writer.backup(f.file, zip);
  const files: Uint8Array[] = [];
  await readZip(zip, (_name, bytes) => {
    files.push(bytes);
  });
  expect(files).toHaveLength(1);
  expect(Buffer.from(files[0]!).toString()).toContain("gx:Track");
  await f.writer.execute({
    kind: "rebuild",
    database: f.file,
    output: path.join(f.dir, "out"),
  });
  for (const name of ["Default.kml", "Default.Mobile.kml"]) {
    const text = readFileSync(path.join(f.dir, "out", name));
    expect(text.toString()).toContain("2026-10-14T00:00:00.000001Z");
    expect(
      (
        await f.xml.run(text, { kind: "tracks", source: name })
      ).tracks!.tracks.flatMap((t) => t.segments),
    ).toHaveLength(2);
  }
});
it("collection choices intersect selected entries with categories and keep the chosen layout", async () => {
  const f = await fixture();
  const train = "Train/2026-11-16 train.kml";
  const other = "Default/2026-11-17 other.kml";
  transaction(f.file, true, (db) => {
    addEntry(db, train, raw, "Train");
    addEntry(db, other, raw, "Default");
  });
  const second = "Default/2026-11-18 second.kml";
  transaction(f.file, true, (db) => addEntry(db, second, raw, "Default"));
  for (const singlePlacemark of [false, true]) {
    const output = path.join(f.dir, singlePlacemark ? "single" : "grouped");
    const result = await f.writer.execute({
      kind: "rebuild",
      database: f.file,
      output,
      entries: [f.name, second, train],
      collection: { singlePlacemark, categories: ["Default", "Flight"] },
    });
    const suffix = singlePlacemark ? ".SinglePlacemark.kml" : ".kml";
    expect(result.paths).toEqual(
      ["Default", "Flight"].map((category) =>
        path.join(output, category + suffix),
      ),
    );
    const bytes = readFileSync(result.paths![0]!);
    withDocument(bytes, (doc) => {
      const count = (xpath: string) => doc.find(xpath, namespaces).length;
      if (singlePlacemark) {
        expect(count("//kml:Placemark")).toBe(1);
        expect(count("//kml:Placemark/kml:MultiGeometry/gx:Track")).toBe(2);
        expect(count("//kml:MultiGeometry/kml:LineString")).toBe(6);
      } else {
        expect(
          count("//kml:Document[kml:name='202610' or kml:name='202611']"),
        ).toBe(2);
        expect(count("//kml:Folder[kml:name='2026-11-18 second']")).toBe(1);
        expect(count("//kml:Folder[kml:name='2026-11-17 other']")).toBe(0);
      }
    });
    const imported = (
      await f.xml.run(bytes, { kind: "tracks", source: "collection" })
    ).tracks!;
    expect(imported.tracks.flatMap((t) => t.segments)).toHaveLength(6);
    if (singlePlacemark) {
      expect(imported.tracks).toHaveLength(1);
      withDocument(readFileSync(result.paths![1]!), (doc) => {
        expect(doc.find("//kml:Placemark", namespaces)).toHaveLength(1);
        expect(doc.find("//kml:MultiGeometry/*", namespaces)).toHaveLength(0);
      });
    }
  }
});
it("reuses prepared fragments across workers and only parses added or changed tracks", async () => {
  const f = await fixture();
  const dir = path.join(f.dir, "cache");
  const prepare = new ArchiveClient(dir);
  clean.push(() => prepare.close());
  const selection = { categories: ["Default" as const] };
  const first = await prepare.collectionSizes(f.file, selection);
  const cold = (await prepare.stats()).parses;
  expect(cold).toBe(1);
  await prepare.close();
  const client = new ArchiveClient(dir);
  clean.push(() => client.close());
  expect(await client.collectionSizes(f.file, selection)).toEqual(first);
  for (const lightweight of [false, true]) {
    const request = {
      kind: "rebuild" as const,
      database: f.file,
      collection: { ...selection, lightweight, singlePlacemark: lightweight },
    };
    const result = await client.execute({
      ...request,
      output: path.join(f.dir, "warm"),
    });
    const fresh = await f.writer.execute({
      ...request,
      output: path.join(f.dir, "fresh"),
    });
    const bytes = readFileSync(result.paths![0]!);
    expect(bytes).toEqual(readFileSync(fresh.paths![0]!));
    expect(bytes.length).toBe(
      lightweight ? first.lightweightBytes : first.regularBytes,
    );
  }
  const parses = async () => (await client.stats()).parses;
  expect(await parses()).toBe(0);
  const next = "Default/2026-11-15 more.kml";
  const id = transaction(
    f.file,
    true,
    (db) => addEntry(db, next, raw, "Default").id,
  );
  const both = await client.collectionSizes(f.file, selection);
  expect(both.matched).toBe(2);
  const added = await parses();
  expect(added).toBe(cold);
  expect(
    await client.collectionSizes(f.file, { ...selection, entries: [f.name] }),
  ).toEqual(first);
  const settings = trackDetail(f.file, f.id).settings;
  f.set({ ...settings, gaps: [] });
  const changed = await client.collectionSizes(f.file, selection);
  expect(changed.lightweightBytes).toBeLessThan(both.lightweightBytes);
  expect(await parses()).toBe(added + cold);
  const beforeDelete = await parses();
  await client.execute({
    kind: "delete",
    database: f.file,
    request: {
      archive_id: readTransaction(f.file, archiveId),
      request_key: randomUUID(),
      expected: reference(f.versions.current(id)),
    },
  });
  const remaining = await client.collectionSizes(f.file, selection);
  expect(remaining.matched).toBe(1);
  expect(await parses()).toBe(beforeDelete);
  const db = new Database(path.join(dir, "collections-v1.sqlite3"), {
    readonly: true,
  });
  try {
    expect(db.prepare("SELECT DISTINCT entry FROM fragments").all()).toEqual([
      { entry: f.id },
    ]);
  } finally {
    db.close();
  }
});

it("shares one standalone KML and one projection across ZIP profiles, TAR and both collections", async () => {
  const f = await fixture(),
    dir = path.join(f.dir, "cache");
  const client = new ArchiveClient(dir);
  clean.push(() => client.close());
  const selection = { entries: [f.name], categories: ["Default" as const] };
  const standalone = readTransaction(f.file, (db) => exportDisplay(db, f.name));
  await client.prepareExport(f.file, { entries: selection.entries });
  expect((await client.stats()).parses).toBe(1);
  const sizes = await client.collectionSizes(f.file, selection);
  const readCache = () => {
    const db = new Database(path.join(dir, "collections-v1.sqlite3"), {
      readonly: true,
    });
    try {
      expect(db.prepare("SELECT count(*) FROM fragments").pluck().get()).toBe(
        2,
      );
      return db
        .prepare("SELECT layout,payload FROM fragments WHERE light=0")
        .get() as { layout: string; payload: Buffer };
    } finally {
      db.close();
    }
  };
  for (const [format, compression] of [
    ["zip-deflate", "normal"],
    ["zip-zstd", "extreme"],
    ["zip-zstd", "normal"],
    ["zip-deflate", "extreme"],
    ["zip-deflate", "store"],
    ["tar-xz", "normal"],
  ] as const) {
    const encoding = { format, compression };
    await client.prepareExport(f.file, {
      entries: selection.entries,
      encoding,
    });
    const cached = readCache();
    const output = path.join(
      f.dir,
      format === "tar-xz" ? "test.tar.xz" : "test.zip",
    );
    await client.execute({
      kind: "backup",
      database: f.file,
      output,
      temporary: true,
      entries: selection.entries,
      exportOptions: encoding,
    });
    const files: string[] = [];
    await readPackedExport(
      output,
      (name, bytes) => {
        files.push(name);
        expect(Buffer.from(bytes)).toEqual(standalone);
      },
      encoding,
    );
    expect(files).toEqual([f.name]);
    if (format !== "tar-xz" && compression !== "store") {
      const { codec, level } = exportEncoding(encoding);
      expect(JSON.parse(cached.layout).encoding).toEqual({ codec, level });
      expect(readFileSync(output).includes(cached.payload)).toBe(true);
    }
    expect(await client.collectionSizes(f.file, selection)).toEqual(sizes);
  }
  for (const lightweight of [false, true]) {
    const result = await client.execute({
      kind: "rebuild",
      database: f.file,
      output: path.join(f.dir, "out"),
      entries: selection.entries,
      collection: {
        categories: selection.categories,
        lightweight,
        singlePlacemark: lightweight,
      },
    });
    expect(statSync(result.paths![0]!).size).toBe(
      lightweight ? sizes.lightweightBytes : sizes.regularBytes,
    );
  }
  expect((await client.stats()).parses).toBe(1);
});

it("preserves inherited namespaces, UTF-8 boundaries, comments, CDATA and style references in shared exports", async () => {
  const f = await fixture();
  const dir = path.join(f.dir, "cache");
  const client = new ArchiveClient(dir);
  clean.push(() => client.close());
  const entry = "Default/2026-11-15 长 & 河.kml";
  const content =
    Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><!--前言--><kml xmlns="${namespaces.kml}" xmlns:x="urn:travel" xml:lang="zh" hint="地图"><Document>
 <Style id="s"><LineStyle><width>2</width></LineStyle></Style>
 <Placemark><name>山川</name><styleUrl>#s</styleUrl><description><![CDATA[</kml> & <路线>]]></description>
 <ExtendedData><x:custom>补充</x:custom></ExtendedData>
 <LineString><coordinates>120,30 121,31</coordinates></LineString></Placemark><!--保留-->
 </Document></kml><!--后记-->`);
  transaction(f.file, true, (db) => addEntry(db, entry, content, "Default"));
  const selection = { entries: [entry], categories: ["Default" as const] };
  const sizes = await client.collectionSizes(f.file, selection);
  const output = path.join(f.dir, "shared.zip");
  await client.execute({
    kind: "backup",
    database: f.file,
    entries: [entry],
    temporary: true,
    output,
    exportOptions: { format: "zip-deflate", compression: "normal" },
  });
  const expected = readTransaction(f.file, (db) => exportDisplay(db, entry));
  await readZip(output, (name, bytes) => {
    expect(name).toBe(entry);
    expect(Buffer.from(bytes)).toEqual(expected);
  });
  const result = await client.execute({
    kind: "rebuild",
    database: f.file,
    entries: [entry],
    output: path.join(f.dir, "out"),
    collection: { categories: selection.categories, singlePlacemark: false },
  });
  const bytes = readFileSync(result.paths![0]!);
  expect(bytes.length).toBe(sizes.regularBytes);
  expect(bytes.toString()).toContain("<!--保留-->");
  expect(bytes.toString()).not.toMatch(/前言|后记/);
  withDocument(bytes, (doc) => {
    const ns = { ...namespaces, x: "urn:travel" };
    expect(doc.get("//x:custom", ns)?.content).toBe("补充");
    expect(doc.get("//kml:description", ns)?.content).toBe("</kml> & <路线>");
    expect(doc.get("//kml:styleUrl", ns)?.content).toBe(
      "#" + doc.get("//kml:Document/kml:Style/@id", ns)?.content,
    );
    expect(doc.get("//kml:Folder[@xml:lang='zh']/kml:name", ns)?.content).toBe(
      "2026-11-15 长 & 河",
    );
  });
  expect((await client.stats()).parses).toBe(1);
});

it("repairs broken cache entries and exports with an unavailable cache", async () => {
  const f = await fixture();
  const cacheDir = path.join(f.dir, "cache");
  const file = path.join(cacheDir, "collections-v1.sqlite3");
  const selection = { categories: ["Default" as const] };
  const expected = collectionSizes(f.file, selection, { cacheDir });
  const db = new Database(file);
  try {
    db.exec(
      "UPDATE fragments SET bytes=123 WHERE light=0; UPDATE fragments SET payload=x'00' WHERE light=1",
    );
  } finally {
    db.close();
  }
  expect(collectionSizes(f.file, selection, { cacheDir })).toEqual(expected);
  const request = {
    kind: "rebuild" as const,
    database: f.file,
    output: path.join(f.dir, "out"),
    collection: { ...selection, lightweight: true, singlePlacemark: true },
  };
  const exported = await rebuild(request, { cacheDir });
  const data = readFileSync(exported.paths![0]!);
  expect(data.length).toBe(expected.lightweightBytes);
  const uncached = await rebuild(request, { cacheDir: file });
  expect(readFileSync(uncached.paths![0]!)).toEqual(data);
  writeFileSync(file, "damaged");
  expect(collectionSizes(f.file, selection, { cacheDir })).toEqual(expected);
  const repaired = new Database(file, { readonly: true });
  try {
    expect(
      repaired.prepare("SELECT count(*) FROM fragments").pluck().get(),
    ).toBe(2);
  } finally {
    repaired.close();
  }
});

it("keeps finished fragments when interrupted and never publishes a cancelled stage", async () => {
  const f = await fixture();
  const cacheDir = path.join(f.dir, "cache");
  const selection = { categories: ["Default" as const] };
  const next = "Default/2026-11-15 more.kml";
  transaction(f.file, true, (db) => addEntry(db, next, raw, "Default"));
  let calls = 0;
  const check = () => {
    if (++calls === 3) throw new AppError("CANCELLED", "操作已取消");
  };
  expect(() => collectionSizes(f.file, selection, { cacheDir, check })).toThrow(
    "操作已取消",
  );
  const client = new ArchiveClient(cacheDir);
  clean.push(() => client.close());
  await client.collectionSizes(f.file, { ...selection, entries: [f.name] });
  expect((await client.stats()).parses).toBe(0);
  const output = path.join(f.dir, "out");
  const request = {
    kind: "rebuild" as const,
    database: f.file,
    output,
    collection: { ...selection, singlePlacemark: false },
  };
  const result = await rebuild({ ...request, entries: [f.name] }, { cacheDir });
  const previous = readFileSync(result.paths![0]!);
  calls = 0;
  await expect(rebuild(request, { cacheDir, check })).rejects.toMatchObject({
    code: "CANCELLED",
  });
  expect(readdirSync(output)).toEqual(["Default.kml"]);
  expect(readFileSync(result.paths![0]!)).toEqual(previous);
  const completed = await client.execute(request);
  expect(readFileSync(completed.paths![0]!).length).toBeGreaterThan(
    previous.length,
  );
  expect((await client.stats()).parses).toBe(0);
});

it("exports only visible lightweight lines and explicit tunnels without changing the archive", async () => {
  const f = await fixture();
  const settings = trackDetail(f.file, f.id).settings;
  const [first, middle, last] = settings.order;
  f.set({
    ...settings,
    ignored: [middle!],
    gaps: [{ from: first!, to: last!, reason: "tunnel" }],
  });
  const before = meta(f.file);
  const result = await f.writer.execute({
    kind: "rebuild",
    database: f.file,
    output: path.join(f.dir, "light"),
    collection: {
      singlePlacemark: true,
      lightweight: true,
      categories: ["Default"],
    },
  });
  expect(result.warnings).toEqual([]);
  expect(result.paths).toEqual([
    path.join(f.dir, "light", "Default.Lightweight.kml"),
  ]);
  const bytes = readFileSync(result.paths![0]!);
  expect(bytes.toString()).not.toMatch(
    /ExtendedData|Schema|gx:|tt:|<when>|xmlns:| id=/,
  );
  withDocument(bytes, (doc) => {
    expect(doc.find("//kml:Placemark", namespaces)).toHaveLength(1);
    expect(doc.get("//kml:LineStyle/kml:color", namespaces)?.content).toBe(
      "ff2257ff",
    );
    expect(
      doc
        .find("//kml:MultiGeometry/kml:LineString/kml:coordinates", namespaces)
        .map((n) => n.content),
    ).toEqual([
      "120,30 120.01,30",
      "120.04,30 120.05,30",
      "120.01,30 120.04,30",
    ]);
  });
  expect(meta(f.file)).toEqual(before);
  expect(Buffer.from(f.store.readBytes(f.file, f.name))).toEqual(raw);
});

it("preserves fine detail, repeated visits and segment boundaries in lightweight KML", async () => {
  const f = await fixture();
  const entry = "Default/2026-11-19 crossing.kml";
  const source =
    Buffer.from(`<kml xmlns="${namespaces.kml}" xmlns:gx="${namespaces.gx}"><Document>
    <name>设备记录</name><Placemark><name>起点</name><Point><coordinates>5,6</coordinates></Point></Placemark>
    <Placemark><description>时长</description><MultiGeometry>
      <gx:Track><gx:coord>179.99999991 0 0</gx:coord><gx:coord>179.99999991 0 1</gx:coord><gx:coord>179.99999991 0 1</gx:coord><gx:coord>180 0 2.00</gx:coord><gx:coord>-179.99999991 0 -1</gx:coord></gx:Track>
      <LineString><coordinates>1,2,4.00 1,2 1,2 3,4 1,2</coordinates></LineString>
      <LineString><coordinates>1,2 1,2 1,2</coordinates></LineString>
      <LineString><coordinates>3,4</coordinates></LineString>
    </MultiGeometry></Placemark></Document></kml>`);
  transaction(f.file, true, (db) => addEntry(db, entry, source, "Default"));
  for (const keepAltitude of [false, true]) {
    const result = await f.writer.execute({
      kind: "rebuild",
      database: f.file,
      output: path.join(f.dir, "light"),
      entries: [entry],
      collection: {
        singlePlacemark: true,
        lightweight: true,
        keepAltitude,
        categories: ["Default"],
      },
    });
    expect(result.warnings).toEqual([]);
    const bytes = readFileSync(result.paths![0]!);
    expect(bytes.toString()).not.toMatch(
      /设备记录|起点|时长|<Point>|NaN|undefined/,
    );
    withDocument(bytes, (doc) => {
      expect(
        doc.find("//kml:coordinates", namespaces).map((n) => n.content),
      ).toEqual([
        keepAltitude
          ? "179.99999991,0,0 179.99999991,0,1 180,0,2 -179.99999991,0,-1"
          : "179.99999991,0 180,0 -179.99999991,0",
        keepAltitude ? "1,2,4 1,2 3,4 1,2" : "1,2 3,4 1,2",
        "1,2 1,2",
        "3,4 3,4",
      ]);
      expect(readTrackData(doc).tracks[0]!.segments).toHaveLength(4);
    });
  }
});

it("bounds distance evaluations on a long zigzag and skips them for unmappable extensions", () => {
  const n = 2048;
  const latitude = Float64Array.from({ length: n }, (_, i) => 35 + i * 0.0001);
  const longitude = Float64Array.from(latitude, (_, i) =>
    i % 2 ? 0.001 : -0.001,
  );
  const asin = Math.asin;
  let visits = 0;
  Math.asin = (value) => {
    visits++;
    return asin(value);
  };
  try {
    const keep = rdpSamples(longitude, latitude, 1);
    expect(visits).toBeGreaterThan(n);
    expect(visits).toBeLessThanOrEqual(n * (1 + Math.ceil(Math.log2(n))));
    expect(keep.includes(0)).toBe(false);
    const raw = Buffer.from(
      '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><LineString><coordinates>179,0 180,0 -179,0</coordinates><x:samples xmlns:x="urn:vendor">a b c</x:samples></LineString></Placemark></kml>',
    );
    withDocument(raw, (doc) => {
      const segment = readTrackData(doc).tracks[0]!.segments[0]!;
      const node = doc.get("//kml:LineString", namespaces) as XmlElement;
      visits = 0;
      simplifyTrack(node, segment, 100);
      expect(visits).toBe(0);
      expect(node.get("kml:coordinates", namespaces)?.content).toBe(
        "179,0 180,0 -179,0",
      );
    });
  } finally {
    Math.asin = asin;
  }
});

it("simplifies each collection segment in meters and keeps original aligned samples in both layouts", async () => {
  const f = await fixture();
  const entry = "Flight/2026-11-19 crossing.kml";
  const times = ["00", "01", "02"].map(
    (second) => `2026-11-19T00:00:${second}.123456Z`,
  );
  const coords = ["179.999 0 120.10", "180 0.0001 250", "-179.999 0 340.30"];
  const source =
    Buffer.from(`<kml xmlns="${namespaces.kml}" xmlns:gx="${namespaces.gx}"><Document><Placemark><gx:Track>
    ${times.map((t) => `<when>${t}</when>`).join("")}
    ${coords.map((c) => `<gx:coord>${c}</gx:coord>`).join("")}
    <gx:angles>1</gx:angles><gx:angles>2</gx:angles><gx:angles>3</gx:angles>
    <ExtendedData><Data name="GxTrackExtendedData"><value>1.20,2;3.40,4;5.60,6;</value></Data><SchemaData><gx:SimpleArrayData name="speed"><gx:value>11</gx:value><gx:value>22</gx:value><gx:value>33</gx:value></gx:SimpleArrayData></SchemaData></ExtendedData>
    </gx:Track></Placemark><Placemark><LineString><coordinates>2,0,9.90 3,0,44 4,0,5.50</coordinates></LineString></Placemark>
    <Placemark><gx:Track><when>${times[0]}</when><gx:coord>4 0</gx:coord><gx:coord>5 0</gx:coord><gx:coord>6 0</gx:coord></gx:Track></Placemark>
    </Document></kml>`);
  transaction(f.file, true, (db) =>
    seedLegacySamples(db, entry, source, "Flight"),
  );
  for (const singlePlacemark of [true, false]) {
    for (const rdpToleranceMeters of [0, 5, 12.5]) {
      const result = await f.writer.execute({
        kind: "rebuild",
        database: f.file,
        output: path.join(f.dir, "rdp"),
        entries: [entry],
        collection: {
          singlePlacemark,
          categories: ["Flight"],
          rdpToleranceMeters,
        },
      });
      expect(result.warnings).toEqual([]);
      withDocument(readFileSync(result.paths![0]!), (doc) => {
        const values = (xpath: string) =>
          doc.find(xpath, namespaces).map((node) => node.content);
        const kept = rdpToleranceMeters > 11.2 ? [0, 2] : [0, 1, 2];
        const first = "(//gx:Track)[1]";
        expect(values(first + "/gx:coord")).toEqual(kept.map((i) => coords[i]));
        expect(values(first + "/kml:when")).toEqual(kept.map((i) => times[i]));
        expect(values(first + "/gx:angles")).toEqual(
          kept.map((i) => String(i + 1)),
        );
        expect(
          values(first + "//kml:Data[@name='GxTrackExtendedData']/kml:value"),
        ).toEqual([
          kept.map((i) => ["1.20,2;", "3.40,4;", "5.60,6;"][i]).join(""),
        ]);
        expect(values(first + "//gx:value")).toEqual(
          kept.map((i) => String(11 * (i + 1))),
        );
        expect(values("//kml:LineString/kml:coordinates")).toEqual([
          rdpToleranceMeters ? "2,0,9.90 4,0,5.50" : "2,0,9.90 3,0,44 4,0,5.50",
        ]);
        expect(values("(//gx:Track)[2]/gx:coord")).toEqual([
          "4 0",
          "5 0",
          "6 0",
        ]);
      });
    }
  }
  for (const rdpToleranceMeters of [0, 12.5, 0]) {
    const result = await f.writer.execute({
      kind: "rebuild",
      database: f.file,
      output: path.join(f.dir, "rdp-light"),
      entries: [entry],
      collection: {
        singlePlacemark: true,
        lightweight: true,
        categories: ["Flight"],
        rdpToleranceMeters,
      },
    });
    expect(result.warnings).toEqual([]);
    const xml = readFileSync(result.paths![0]!, "utf8");
    expect(xml).toContain(
      rdpToleranceMeters
        ? ">179.999,0 -179.999,0<"
        : ">179.999,0 180,0.0001 -179.999,0<",
    );
    expect(xml).toContain(rdpToleranceMeters ? ">2,0 4,0<" : ">2,0 3,0 4,0<");
  }
  expect(Buffer.from(f.store.readBytes(f.file, entry))).toEqual(source);
});
it("opts into segment-linked Placemark samples in a single Placemark and preserves them on re-export", async () => {
  const f = await fixture();
  const data = (speeds: number[]) =>
    `<ExtendedData><SchemaData schemaUrl="#device"><SimpleData name="note">only samples requested</SimpleData><gx:SimpleArrayData name="speed">${speeds.map((n) => `<gx:value>${n}</gx:value>`).join("")}</gx:SimpleArrayData></SchemaData></ExtendedData>`;
  const line =
    "<LineString><coordinates>10,1 11,1 12,1</coordinates></LineString>";
  const track =
    "<gx:Track><gx:coord>20 1</gx:coord><gx:coord>21 1</gx:coord><gx:coord>22 1</gx:coord></gx:Track>";
  const entry = "Train/2026-11-19 samples.kml";
  const source = Buffer.from(
    `<kml xmlns="${namespaces.kml}" xmlns:gx="${namespaces.gx}"><Document><Schema id="device"><gx:SimpleArrayField name="speed" type="double"/></Schema><Placemark>${data([10, 20, 30])}${line}</Placemark><Placemark>${data([40, 50, 60])}${track}</Placemark><Placemark>${data([99])}${line}</Placemark><Placemark>${data([7, 8, 9])}<MultiGeometry>${line}${track}</MultiGeometry></Placemark></Document></kml>`,
  );
  const id = transaction(
    f.file,
    true,
    (db) => seedLegacySamples(db, entry, source, "Train").id,
  );
  const hide = (id: string, indices: number[]) => {
    const settings = trackDetail(f.file, id).settings;
    f.versions.publish({
      archive_id: readTransaction(f.file, archiveId),
      request_key: randomUUID(),
      kind: "presentation",
      algorithm_version: "test",
      params: {},
      inputs: [f.versions.current(id)],
      outputs: [
        {
          kind: "presentation",
          entry_id: id,
          settings: {
            ...settings,
            ignored: indices.map((i) => settings.order[i]!),
          },
        },
      ],
    });
  };
  hide(id, [4]);
  const run = async (name: string, includePlacemarkSamples?: boolean) => {
    const r = await f.writer.execute({
      kind: "rebuild",
      database: f.file,
      output: path.join(f.dir, "samples"),
      entries: [name],
      collection: {
        singlePlacemark: true,
        categories: ["Train"],
        rdpToleranceMeters: 100,
        includePlacemarkSamples,
      },
    });
    return { raw: readFileSync(r.paths![0]!), warnings: r.warnings };
  };
  const inspect = (bytes: Buffer) =>
    withDocument(bytes, (doc) => {
      const ns = { ...namespaces, tt: "urn:tracktool:display:2" };
      expect(doc.find("//kml:Placemark", ns)).toHaveLength(1);
      const ids = doc.find("//*[@id]/@id").map((a) => a.content);
      expect(new Set(ids).size).toBe(ids.length);
      const links = doc.find("//tt:sampleSource", ns);
      expect(
        doc.find("//kml:ExtendedData/kml:SchemaData/gx:SimpleArrayData", ns),
      ).toHaveLength(links.length);
      expect(doc.find("//kml:SimpleData", ns)).toHaveLength(0);
      return links.map((link) => {
        const target = (attr: string) =>
          doc.get(`//*[@id='${link.get("@" + attr)!.content.slice(1)}']`)!;
        const schema = target("data"),
          geometry = target("geometry");
        expect(ids).toContain(schema.get("@schemaUrl")!.content.slice(1));
        return [
          geometry.get("./gx:coord | ./kml:coordinates", ns)!.content,
          schema.find(".//gx:value", ns).map((v) => v.content),
        ];
      });
    });
  expect(inspect((await run(entry)).raw)).toEqual([]);
  const selected = await run(entry, true);
  expect(inspect(selected.raw), JSON.stringify(selected.warnings)).toEqual([
    ["10,1 11,1 12,1", ["10", "20", "30"]],
    ["20 1", ["40", "50", "60"]],
  ]);
  expect(selected.warnings?.join(" ")).toContain("点数不符");
  expect(selected.warnings?.join(" ")).toContain("无法确定");
  const again = "Train/2026-11-20 again.kml";
  const imported = transaction(
    f.file,
    true,
    (db) => addEntry(db, again, selected.raw, "Train").id,
  );
  hide(imported, [0]);
  const reexport = await run(again, true);
  expect(inspect(reexport.raw)).toEqual([["20 1", ["40", "50", "60"]]]);
  expect(reexport.warnings).toEqual([]);
  expect(Buffer.from(f.store.readBytes(f.file, entry))).toEqual(source);
});

it("exports over 1000 source placemarks as one placemark with separate lines", async () => {
  const f = await fixture();
  const entry = "Train/undated.kml";
  const mark =
    "<Placemark><LineString><coordinates>12,34 56,78</coordinates></LineString></Placemark>";
  const folder = `<Folder>${mark.repeat(25)}</Folder>`;
  const source = Buffer.from(
    `<kml xmlns="${namespaces.kml}"><Document>${folder.repeat(40)}${mark}</Document></kml>`,
  );
  transaction(f.file, true, (db) => addEntry(db, entry, source, "Train"));
  const result = await f.writer.execute({
    kind: "rebuild",
    database: f.file,
    output: path.join(f.dir, "single"),
    entries: [entry],
    collection: { singlePlacemark: true, categories: ["Train"] },
  });
  withDocument(readFileSync(result.paths![0]!), (doc) => {
    expect(doc.find("//kml:Placemark", namespaces)).toHaveLength(1);
    expect(
      doc.find("//kml:Placemark/kml:MultiGeometry/kml:LineString", namespaces),
    ).toHaveLength(1001);
  });
}, 20_000);
it("overview display caches include settings identity while raw coordinate caches and old generations remain reusable", async () => {
  const f = await fixture(),
    root = path.join(f.dir, "overview");
  const build = () => {
    const stamp = readStamp(f.file);
    return buildOverview(
      {
        source: f.file,
        root,
        crs: "wgs84",
        stamp,
        fingerprint: fingerprint(stamp, "wgs84"),
        budget: 128 * 1024 ** 2,
      },
      () => {},
    );
  };
  const first = await build(),
    key = first.entries[0]!.display_key!,
    mtime = statSync(objectPath(root, f.ref().sha256)).mtimeMs;
  expect((await readObject(root, key)).segments).toHaveLength(5);
  const d = trackDetail(f.file, f.id);
  f.set({ ...d.settings, ignored: [d.settings.order[1]!] });
  const second = await build();
  expect(second.fingerprint).not.toBe(first.fingerprint);
  expect(second.entries[0]!.display_key).not.toBe(key);
  expect(
    (await readObject(root, second.entries[0]!.display_key!)).segments,
  ).toHaveLength(2);
  expect((await readObject(root, key)).segments).toHaveLength(5);
  expect(statSync(objectPath(root, f.ref().sha256)).mtimeMs).toBe(mtime);
});
it("reading original track data retains timed samples even when their segment is hidden", async () => {
  const f = await fixture(),
    d = trackDetail(f.file, f.id);
  f.set({ ...d.settings, ignored: d.settings.order });
  const data = await f.store.readTrackData(f.file, d.entry.path);
  expect(
    data.data.tracks.some((t) => t.segments.some((s) => s.time_us?.length)),
  ).toBe(true);
  expect(
    (await f.display()).features.every(
      (feature) => feature.geometry.coordinates.length === 0,
    ),
  ).toBe(true);
});
it("CLI display export has a read-only dry run and refuses to overwrite targets", async () => {
  const f = await fixture(),
    out = path.join(f.dir, "display.kml"),
    before = meta(f.file);
  const args = [
    "dist/node/cli/main.js",
    "track",
    "export",
    f.id,
    "--archive",
    f.file,
    "--output",
    out,
  ];
  const dry = spawnSync(process.execPath, [...args, "--dry-run"], {
    encoding: "utf8",
  });
  expect(dry.status, dry.stderr).toBe(0);
  expect(existsSync(out)).toBe(false);
  const written = spawnSync(process.execPath, args, { encoding: "utf8" });
  expect(written.status, written.stderr).toBe(0);
  expect(readFileSync(out, "utf8")).toContain("tracktool:display:2");
  expect(spawnSync(process.execPath, args).status).not.toBe(0);
  expect(meta(f.file)).toEqual(before);
});

it("stores annotations only in SQL, seals snapshots and rejects invalid cross-version endpoints atomically", async () => {
  const f = await fixture();
  const detail = trackDetail(f.file, f.id);
  const [a, b, c] = detail.settings.order as [string, string, string];
  f.set({
    ...detail.settings,
    gaps: [
      { from: a, to: b, reason: "tunnel" },
      { from: b, to: c, reason: "other" },
    ],
  });
  const ref = f.ref();
  readTransaction(f.file, (db) => {
    const stored = db
      .prepare("SELECT settings_json FROM track_presentations WHERE id=?")
      .get(ref.presentation_id) as { settings_json: string };
    expect(JSON.parse(stored.settings_json)).not.toHaveProperty("gaps");
    expect(
      db
        .prepare(
          "SELECT reason FROM track_gap_annotations WHERE presentation_id=? ORDER BY reason",
        )
        .all(ref.presentation_id),
    ).toEqual([{ reason: "other" }, { reason: "tunnel" }]);
  });
  const before = meta(f.file);
  for (const sql of [
    "UPDATE track_gap_annotations SET reason='other' WHERE presentation_id=?",
    "DELETE FROM track_gap_annotations WHERE presentation_id=?",
    "INSERT INTO track_gap_annotations SELECT presentation_id,version_id,to_segment_id,from_segment_id,reason FROM track_gap_annotations WHERE presentation_id=?",
  ])
    expect(() =>
      transaction(f.file, true, (db) =>
        db.prepare(sql).run(ref.presentation_id),
      ),
    ).toThrow();
  expect(() =>
    transaction(f.file, true, (db) =>
      db
        .prepare("INSERT INTO track_gap_annotations VALUES (?,?,?,?,?)")
        .run("new-snapshot", "wrong-version", a, b, "tunnel"),
    ),
  ).toThrow(/FOREIGN KEY/);
  expect(meta(f.file)).toEqual(before);
  expect(
    trackDetail(
      f.file,
      f.id,
      detail.entry.version_id,
      detail.entry.presentation_id,
    ).settings,
  ).toEqual(detail.settings);
});
it("export visibility changes only tunnel geometry and retains annotation metadata", async () => {
  const f = await fixture();
  const d = trackDetail(f.file, f.id);
  const [a, b, c] = d.settings.order as [string, string, string];
  f.set({
    ...d.settings,
    gaps: [
      { from: a, to: b, reason: "tunnel" },
      { from: b, to: c, reason: "other" },
    ],
  });
  const before = meta(f.file);
  const shown = readTransaction(f.file, (db) => exportDisplay(db, f.name));
  const hidden = readTransaction(f.file, (db) =>
    exportDisplay(db, f.name, undefined, false),
  );
  expect(Buffer.from(shown).toString()).toContain("<name>连接线</name>");
  expect(Buffer.from(hidden).toString()).not.toContain("<name>连接线</name>");
  expect(Buffer.from(hidden).toString()).toContain("tunnel");
  expect(Buffer.from(hidden).toString()).toContain("other");
  expect(meta(f.file)).toEqual(before);
});

it("backs up, restores and verifies annotations as part of the immutable snapshot digest", async () => {
  const f = await fixture();
  const { fullBackup, restoreBackup } =
    await import("../../dist/node/infrastructure/archive/full-backup.js");
  const { default: Database } = await import("better-sqlite3");
  const backup = path.join(f.dir, "full.sqlite3");
  await fullBackup(f.file, backup);
  const restored = path.join(f.dir, "restored");
  await restoreBackup(backup, restored);
  expect(
    trackDetail(path.join(restored, "archive.sqlite3"), f.id).settings,
  ).toEqual(trackDetail(f.file, f.id).settings);
  const db = new Database(backup);
  try {
    db.exec(
      "DROP TRIGGER gap_annotation_no_update; UPDATE track_gap_annotations SET reason='other'",
    );
  } finally {
    db.close();
  }
  await expect(
    restoreBackup(backup, path.join(f.dir, "corrupt")),
  ).rejects.toThrow("Presentation digest mismatch");
});

it("retains tunnel identity in overview caches for both coordinate systems without classifying unknown gaps", async () => {
  const { overviewFeatures } =
    await import("../../dist/node/domain/overview.js");
  for (const crs of ["wgs84", "gcj02"] as const) {
    const features = overviewFeatures(
      "journey",
      [
        [
          [179, 30],
          [-179, 30],
        ],
        [
          [120, 30],
          [120.001, 30],
        ],
      ],
      crs,
      "Train",
      [0],
    );
    expect(
      features
        .filter((feature) => feature.properties.segmentId === "journey:0")
        .every((feature) => feature.properties.gapReason === "tunnel"),
    ).toBe(true);
    expect(
      features
        .filter((feature) => feature.properties.segmentId === "journey:1")
        .every((feature) => feature.properties.gapReason === undefined),
    ).toBe(true);
  }
  const f = await fixture();
  const root = path.join(f.dir, "tunnel-overview");
  const stamp = readStamp(f.file);
  const manifest = await buildOverview(
    {
      source: f.file,
      root,
      crs: "wgs84",
      stamp,
      fingerprint: fingerprint(stamp, "wgs84"),
      budget: 64 * 1024 ** 2,
    },
    () => {},
  );
  const object = await readObject(root, manifest.entries[0]!.display_key!);
  expect(object.tunnel_segments).toEqual([3, 4]);
});
