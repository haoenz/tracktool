import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULTS } from "../../dist/node/domain/config.js";
import { transaction } from "../../dist/node/infrastructure/archive/database.js";
import { trackDetail } from "../../dist/node/infrastructure/archive/track-reader.js";
import { VersionStore } from "../../dist/node/infrastructure/archive/versions.js";
import {
  addEntry,
  ArchiveWriter,
} from "../../dist/node/infrastructure/archive/writer.js";
import { SharedReads } from "../../dist/node/infrastructure/shared-reads.js";
import { XmlWorkers } from "../../dist/node/infrastructure/xml/client.js";
import { createApp } from "../../dist/node/server/app.js";
import { GeometryResponses } from "../../dist/node/server/tracks/geometry.js";

const raw = Buffer.from(
  '<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><LineString><coordinates>120,30 121,31</coordinates></LineString></Placemark><Placemark><LineString><coordinates>122,32 123,33</coordinates></LineString></Placemark></Document></kml>',
);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
async function fixture(budget?: number) {
  const dir = mkdtempSync(join(tmpdir(), "tracktool-geometry-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await new ArchiveWriter().init(dir);
  const file = join(dir, "archive.sqlite3");
  const id = transaction(
    file,
    true,
    (db) => addEntry(db, "a.kml", raw, "Train").id,
  );
  const xml = new XmlWorkers(1, 1);
  cleanup.push(() => xml.close());
  const run = vi.spyOn(xml, "run");
  const readObject = vi.fn(async () => raw);
  const cache = new GeometryResponses({ readObject }, xml, budget);
  const read = (
    original = false,
    presentation_id?: string,
    signal = new AbortController().signal,
  ) => cache.get(file, id, { raw: original, presentation_id }, signal);
  return { dir, file, id, run, readObject, read };
}

it("shares a geometry job until the last client leaves and still verifies the archive on hits", async () => {
  const f = await fixture();
  const request = new AbortController();
  const first = f.read(false, undefined, request.signal);
  const next = f.read();
  request.abort();
  await expect(first).rejects.toMatchObject({ code: "CANCELLED" });
  const bytes = await next;
  expect(f.readObject).toHaveBeenCalledTimes(1);
  expect(await f.read()).toEqual(bytes);
  expect(f.run).toHaveBeenCalledTimes(1);
  f.readObject.mockRejectedValueOnce(new Error("损坏"));
  await expect(f.read()).rejects.toThrow("损坏");
  expect(await f.read()).toEqual(bytes);
});

it("separates original, displayed and historical geometry for the same KML", async () => {
  const f = await fixture();
  const original = await f.read();
  const { entry, settings, archive_id } = trackDetail(f.file, f.id);
  settings.ignored = [settings.order[0]!];
  new VersionStore(f.file).publish({
    archive_id,
    request_key: "hide",
    kind: "presentation",
    algorithm_version: "test",
    params: {},
    inputs: [entry],
    outputs: [{ kind: "presentation", entry_id: f.id, settings }],
  });
  expect(JSON.parse((await f.read()).toString()).segments).toHaveLength(1);
  expect(JSON.parse((await f.read(true)).toString()).segments).toHaveLength(2);
  expect(await f.read(false, entry.presentation_id)).toEqual(original);
  expect(f.run).toHaveBeenCalledTimes(3);
  await expect(f.read(false, "missing")).rejects.toThrow("来源版本");
});

it("does not retain geometry larger than the byte budget", async () => {
  const f = await fixture(1);
  expect(await f.read()).toEqual(await f.read());
  expect(f.run).toHaveBeenCalledTimes(2);
});

it("replaces an abandoned read immediately and ignores its late failure", async () => {
  const reads = new SharedReads<string>();
  const old = Promise.withResolvers<string>();
  const fresh = Promise.withResolvers<string>();
  const a = new AbortController(),
    b = new AbortController();
  const read = vi.fn<(signal: AbortSignal) => Promise<string>>(
    () => old.promise,
  );
  const first = reads.run("key", a.signal, read);
  const second = reads.run("key", b.signal, read);
  const signal = read.mock.calls[0]![0];
  a.abort();
  expect(signal.aborted).toBe(false);
  b.abort();
  expect(signal.aborted).toBe(true);
  const retry = reads.run("key", undefined, () => fresh.promise);
  old.reject(new Error("late failure"));
  await Promise.all(
    [first, second].map((p) =>
      expect(p).rejects.toMatchObject({ code: "CANCELLED" }),
    ),
  );
  const other = reads.run("key", undefined, read);
  fresh.resolve("ok");
  expect(await Promise.all([retry, other])).toEqual(["ok", "ok"]);
  expect(read).toHaveBeenCalledTimes(1);
  await expect(reads.run("key", a.signal, read)).rejects.toMatchObject({
    code: "CANCELLED",
  });
  expect(read).toHaveBeenCalledTimes(1);
});

it("propagates a disconnected HTTP geometry request to XML and accepts a retry", async () => {
  const f = await fixture();
  const app = await createApp({
    configStore: { load: async () => ({ ...DEFAULTS, archive_path: f.dir }) },
    token: "test",
    work: { archive: f.dir, stateDir: join(f.dir, "web"), roots: [f.dir] },
  });
  cleanup.push(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const started = Promise.withResolvers<AbortSignal>();
  const stopped = Promise.withResolvers<void>();
  vi.spyOn(XmlWorkers.prototype, "run").mockImplementationOnce(
    async (_bytes, _op, signal) => {
      if (!signal) throw new Error("missing signal");
      started.resolve(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      stopped.resolve();
      throw new Error("cancelled");
    },
  );
  const url = origin + "/api/tracks/" + f.id + "/geometry";
  const headers = { "x-tracktool-token": "test" };
  const controller = new AbortController();
  const fetchResult = fetch(url, { headers, signal: controller.signal });
  const signal = await started.promise;
  controller.abort();
  await expect(fetchResult).rejects.toMatchObject({ name: "AbortError" });
  await stopped.promise;
  expect(signal.aborted).toBe(true);
  const retry = await fetch(url, { headers });
  expect(retry.headers.get("content-type")).toContain("application/json");
  expect(await retry.json()).toMatchObject({
    segments: [
      {
        coordinates: [
          [120, 30],
          [121, 31],
        ],
      },
      {
        coordinates: [
          [122, 32],
          [123, 33],
        ],
      },
    ],
  });
});
