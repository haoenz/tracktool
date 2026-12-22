import { deepStrictEqual } from "node:assert";
import { existsSync, readFileSync, statSync } from "node:fs";
import { gzipSync, gunzipSync, brotliCompressSync, constants } from "node:zlib";
import Database from "better-sqlite3";
import { trackSamples } from "../dist/node/infrastructure/overview/samples.js";
import { rawObject } from "../dist/node/infrastructure/archive/database.js";
import {
  encodeSamples,
  decodeSamples,
} from "../dist/node/shared/sample-codec.js";

const file = process.argv[2];
if (!file) throw new Error("请提供静止的归档 SQLite 文件路径");
function check() {
  if (existsSync(file + "-wal") && statSync(file + "-wal").size)
    throw new Error("请使用已完成检查点的归档副本");
  return statSync(file!).mtimeMs;
}
const start = check();
const copy = readFileSync(file);
if (start !== check()) throw new Error("归档正在更新");
// Deserialized SQLite images cannot open a WAL. Only adjust the RAM copy.
copy[18] = copy[19] = 1;
const db = new Database(copy, { readonly: true });
const rows = db
  .prepare("select distinct sha256 from active_archive_entries order by sha256")
  .all() as { sha256: string }[];
const versions = [1, 2] as const;
const report = versions.map((version) => ({
  version,
  raw: 0,
  gzip: 0,
  brotli6: 0,
  encodeMs: 0,
  gzipMs: 0,
  inflateMs: 0,
  decodeMs: 0,
  coordinatesMs: 0,
  columns: [
    "shape",
    "coordinates",
    "time",
    "missing",
    "altitude",
    "residual",
    "fields",
  ].map((name) => ({ name, raw: 0, gzip: 0 })),
}));
let points = 0;
for (const { sha256 } of rows) {
  const samples = trackSamples(rawObject(db, sha256));
  points += samples.flat().reduce((n, s) => n + s.longitude.length, 0);
  for (const r of report) {
    const t = performance.now();
    const data = encodeSamples(samples, r.version);
    const a = performance.now();
    const gz = gzipSync(data);
    const b = performance.now();
    const inflated = gunzipSync(gz);
    const c = performance.now();
    const decoded = decodeSamples(inflated);
    r.decodeMs += performance.now() - c;
    r.encodeMs += a - t;
    r.gzipMs += b - a;
    r.inflateMs += c - b;
    deepStrictEqual(decoded, samples);
    const before = performance.now();
    const coords = decodeSamples(inflated, "coordinates");
    r.coordinatesMs += performance.now() - before;
    deepStrictEqual(
      coords,
      samples.map((t) =>
        t.map((s) => ({ ...s, time: null, altitude: null, fields: [] })),
      ),
    );
    r.raw += data.length;
    r.gzip += gz.length;
    if (process.argv.includes("--brotli"))
      r.brotli6 += brotliCompressSync(data, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
      }).length;
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    let offset = 31;
    r.columns.forEach((column, i) => {
      const bytes = view.getUint32(3 + 4 * i, true);
      column.raw += bytes;
      column.gzip += gzipSync(data.subarray(offset, offset + bytes)).length;
      offset += bytes;
    });
  }
}
db.close();
console.log(
  JSON.stringify(
    {
      tracks: rows.length,
      points,
      peakRssKiB: process.resourceUsage().maxRSS,
      report,
    },
    null,
    2,
  ),
);
