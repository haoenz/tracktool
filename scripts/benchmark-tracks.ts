import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { DEFAULTS } from "../dist/node/domain/config.js";
import { createApp } from "../dist/node/server/app.js";
import { transaction } from "../dist/node/infrastructure/archive/database.js";
import {
  addEntry,
  ArchiveWriter,
} from "../dist/node/infrastructure/archive/writer.js";
import {
  archiveId,
  VersionStore,
} from "../dist/node/infrastructure/archive/versions.js";
import { trackHistory } from "../dist/node/infrastructure/archive/track-reader.js";

function kml(count: number) {
  const coordinates = Array.from({ length: count }, (_, i) =>
    [
      (120 + i / 100000).toFixed(6),
      (30 + Math.sin(i / 50) / 10).toFixed(6),
    ].join(","),
  ).join(" ");
  return Buffer.from(
    `<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><LineString><coordinates>${coordinates}</coordinates></LineString></Placemark></Document></kml>`,
  );
}
async function measure(
  label: string,
  iterations: number,
  run: () => Promise<void> | void,
) {
  let started = 0,
    live = 0,
    peak = 0;
  const worker = (thread: Worker) => {
    started++;
    peak = Math.max(peak, ++live);
    thread.once("exit", () => {
      live--;
    });
  };
  process.on("worker", worker);
  const samples: number[] = [];
  try {
    for (let i = 0; i <= iterations; i++) {
      const start = performance.now();
      await run();
      samples.push(performance.now() - start);
    }
  } finally {
    process.off("worker", worker);
  }
  const first = samples.shift()!;
  samples.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      label,
      iterations,
      firstMs: +first.toFixed(2),
      medianMs: +samples[Math.floor(iterations / 2)]!.toFixed(2),
      p95Ms: +samples[Math.ceil(iterations * 0.95) - 1]!.toFixed(2),
      workersStarted: started,
      peakNewWorkers: peak,
      peakProcessRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    }),
  );
}

const dir = mkdtempSync(join(tmpdir(), "tracktool-bench-"));
try {
  await new ArchiveWriter().init(dir);
  const file = join(dir, "archive.sqlite3");
  const add = (n: number) =>
    transaction(
      file,
      true,
      (db) => addEntry(db, `Default/${n}.kml`, kml(n), "Default").id,
    );
  const entries = [1000, 50000].map((points) => ({ points, id: add(points) }));
  const id = add(2),
    store = new VersionStore(file),
    archive = transaction(file, false, archiveId);
  for (let i = 1; i <= 50; i++) {
    const input = store.current(id);
    store.publish({
      archive_id: archive,
      request_key: "bench-" + i,
      kind: "prune",
      algorithm_version: "bench",
      params: {},
      inputs: [input],
      outputs: [
        {
          kind: "version",
          entry_id: id,
          path: input.path,
          category: input.category,
          raw: kml(i + 2),
        },
      ],
    });
  }
  await measure("history-50", 101, () => {
    const page = trackHistory(file, id);
    assert.equal(page.versions.length, 50);
    assert.equal(page.next_cursor, 50);
    assert.ok(page.versions.every((v) => v.presentations.length === 1));
  });
  const app = await createApp({
    configStore: { load: async () => ({ ...DEFAULTS, archive_path: dir }) },
    token: "test",
    access: { publicOrigin: "https://tracktool.test" },
    work: { archive: dir, stateDir: join(dir, "web"), roots: [dir] },
  });
  try {
    await app.ready();
    for (const { points, id } of entries) {
      const read = async () => {
        const response = await app.inject({
          method: "GET",
          url: `/api/tracks/${id}/geometry?raw=true`,
          headers: { host: "tracktool.test", "x-tracktool-token": "test" },
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().segments[0].coordinates.length, points);
      };
      await measure("geometry-" + points, 9, read);
      await measure("geometry-" + points + "-parallel-4", 5, async () => {
        await Promise.all(Array.from({ length: 4 }, read));
      });
    }
  } finally {
    await app.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
