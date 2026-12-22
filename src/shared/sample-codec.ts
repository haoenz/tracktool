import { packGeometry, unpackGeometry, pointLimit } from "./packed.js";
import { AppError } from "./errors.js";

// Track and segment ordinal, then zero-based position in the original arrays,
// identify a sample. No display filtering or simplification belongs here.
export interface SampleSegment {
  type: number;
  longitude: Float64Array;
  latitude: Float64Array;
  time: BigInt64Array | null;
  altitude: Float64Array | null;
  fields: { field: string; rows: string[] }[];
}
export const sampleVersion = 2;
export const sampleBatchLimit = 512;
export const sampleIndexPoints = 800_000;
export const sampleChunkBytes = 2 * 1024 ** 2;
export const maxSampleBytes = 32 * 1024 * 1024;
const header = 3;
function invalid(): never {
  throw new AppError("TOOL", "轨迹采样格式无效或超过容量限制");
}
function put(out: number[], n: bigint) {
  let u = n < 0n ? -n * 2n - 1n : n * 2n;
  while (u >= 128n) {
    out.push(Number(u & 127n) | 128);
    u >>= 7n;
  }
  out.push(Number(u));
}
function reader(bytes: Uint8Array) {
  let offset = 0;
  return {
    byte() {
      return bytes[offset++] ?? invalid();
    },
    next() {
      let value = 0n;
      for (let shift = 0n; shift <= 63n; shift += 7n) {
        const v = bytes[offset++] ?? invalid();
        value |= BigInt(v & 127) << shift;
        if (v < 128) return value & 1n ? -(value >> 1n) - 1n : value >> 1n;
      }
      return invalid();
    },
    done() {
      if (offset !== bytes.length) invalid();
    },
  };
}
const asBytes = (text: string) => new TextEncoder().encode(text);
const json = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
function checkFields(
  value: unknown,
  n: number,
): asserts value is SampleSegment["fields"] {
  if (
    !Array.isArray(value) ||
    value.some(
      (c) =>
        !c ||
        typeof c.field !== "string" ||
        !Array.isArray(c.rows) ||
        c.rows.length !== n ||
        c.rows.some((r: unknown) => typeof r !== "string"),
    )
  )
    invalid();
}
// Store the predictor and the exact binary residual separately. Missing
// heights are represented by the bitmap, never by a sentinel elevation.
function heights(
  values: Float64Array,
  deltas: number[],
  residual: number[],
  missing: Uint8Array,
  base: number,
  scale: number,
) {
  const f = new Float64Array(1),
    bits = new BigInt64Array(f.buffer);
  let prev = 0n;
  for (let i = 0; i < values.length; i++) {
    const x = values[i]!;
    if (Number.isNaN(x)) {
      const j = (base + i) >> 3;
      missing[j] = missing[j]! | (1 << ((base + i) & 7));
      continue;
    }
    if (!Number.isFinite(x)) invalid();
    const predicted = Math.round(x * scale);
    const n = Number.isSafeInteger(predicted) ? BigInt(predicted) : 0n;
    put(deltas, n - prev);
    prev = n;
    f[0] = Number(n) / scale;
    const start = bits[0]!;
    f[0] = x;
    put(residual, bits[0]! - start);
  }
}
export function encodeSamples(
  tracks: SampleSegment[][],
  version: 1 | 2 = sampleVersion,
) {
  const segments = tracks.flat();
  const count = segments.reduce((sum, s) => sum + s.longitude.length, 0);
  if (!count || count > pointLimit || tracks.some((t) => !t.length)) invalid();
  const clock: number[] = [],
    alt: number[] = [],
    tail: number[] = [],
    missing = new Uint8Array(Math.ceil(count / 8));
  let base = 0;
  const shape = tracks.map((track) =>
    track.map((s) => {
      const n = s.longitude.length;
      if (
        !n ||
        s.latitude.length !== n ||
        (s.time && s.time.length !== n) ||
        (s.altitude && s.altitude.length !== n) ||
        !Number.isSafeInteger(s.type)
      )
        invalid();
      checkFields(s.fields, n);
      if (s.time) {
        let prev = 0n;
        for (const t of s.time) {
          put(clock, t - prev);
          prev = t;
        }
      }
      const decimals =
        version === 2 && s.altitude ? heightPrecision(s.altitude) : 3;
      if (s.altitude)
        heights(s.altitude, alt, tail, missing, base, 10 ** decimals);
      base += n;
      return [
        s.type,
        n,
        Number(!!s.time) + 2 * Number(!!s.altitude),
        ...(version === 2 ? [decimals] : []),
      ];
    }),
  );
  const coords = packGeometry(
    {
      segments: segments.map((s) =>
        Array.from(s.longitude, (x, i): [number, number] => [
          x,
          s.latitude[i]!,
        ]),
      ),
    },
    version,
  );
  const columns = [
    asBytes(JSON.stringify(shape)),
    coords,
    Uint8Array.from(clock),
    missing,
    Uint8Array.from(alt),
    Uint8Array.from(tail),
    version === 1
      ? asBytes(JSON.stringify(segments.map((s) => s.fields)))
      : encodeFields(segments),
  ];
  const start = header + 4 * columns.length;
  const length = columns.reduce((n, col) => n + col.length, start);
  if (length > maxSampleBytes) invalid();
  const bytes = new Uint8Array(length),
    view = new DataView(bytes.buffer);
  bytes.set([84, 83, version]);
  let pos = start;
  columns.forEach((col, i) => {
    view.setUint32(header + 4 * i, col.length, true);
    bytes.set(col, pos);
    pos += col.length;
  });
  return bytes;
}

export function decodeSamples(
  bytes: Uint8Array,
  columns: "coordinates" | "altitude" | "analysis" | "all" = "all",
): SampleSegment[][] {
  const version = bytes[2];
  const start = header + 4 * 7;
  if (
    bytes.length < start ||
    bytes.length > maxSampleBytes ||
    bytes[0] !== 84 ||
    bytes[1] !== 83 ||
    (version !== 1 && version !== 2)
  )
    invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  function column(i: number) {
    const end = pos + view.getUint32(header + 4 * i, true);
    if (end > bytes.length) invalid();
    const field = bytes.subarray(pos, end);
    pos = end;
    return field;
  }
  const shape = json(column(0)),
    coords = column(1),
    clock = reader(column(2)),
    missing = column(3),
    alt = reader(column(4)),
    tail = reader(column(5)),
    fields = column(6);
  if (
    pos !== bytes.length ||
    !Array.isArray(shape) ||
    !shape.length ||
    shape.length > pointLimit
  )
    invalid();
  let count = 0,
    numSegments = 0;
  for (const track of shape) {
    if (!Array.isArray(track) || !track.length) invalid();
    for (const row of track) {
      if (
        !Array.isArray(row) ||
        row.length !== (version === 2 ? 4 : 3) ||
        (version === 2 && (row[3] < 0 || row[3] > 9)) ||
        !row.every(Number.isSafeInteger) ||
        row[1] < 1 ||
        row[2] < 0 ||
        row[2] > 3
      )
        invalid();
      count += row[1];
      numSegments++;
      if (count > pointLimit) invalid();
    }
  }
  if (missing.length !== Math.ceil(count / 8)) invalid();
  const geometry = unpackGeometry(
    coords,
    {
      points: count,
      segments: numSegments,
    },
    version,
  );
  if (geometry.tunnel_segments?.length) invalid();
  const withAltitude = columns !== "coordinates";
  const withTime = withAltitude && columns !== "altitude";
  const extra =
    columns === "all"
      ? version === 1
        ? json(fields)
        : decodeFields(
            fields,
            shape.flat().map((r) => r[1]),
          )
      : undefined;
  if (
    columns === "all" &&
    (!Array.isArray(extra) || extra.length !== numSegments)
  )
    invalid();
  let index = 0,
    base = 0;
  const result = (shape as [number, number, number, number?][][]).map((track) =>
    track.map(([type, n, flags, decimals = 3]) => {
      const scale = 10 ** decimals;
      const line = geometry.segments[index]!;
      if (
        line.length !== n ||
        line.some(([x, y]) => Math.abs(x) > 180 || Math.abs(y) > 90)
      )
        invalid();
      const time = withTime && flags & 1 ? new BigInt64Array(n) : null;
      const altitude = withAltitude && flags & 2 ? new Float64Array(n) : null;
      let t = 0n,
        h = 0n;
      const f = new Float64Array(1),
        bits = new BigInt64Array(f.buffer);
      if (withAltitude)
        for (let j = 0; j < n; j++) {
          if (time) {
            t += clock.next();
            time[j] = t;
            if (time[j] !== t) invalid();
          }
          if (altitude) {
            if (missing[(base + j) >> 3]! & (1 << ((base + j) & 7))) {
              altitude[j] = NaN;
              continue;
            }
            h += alt.next();
            f[0] = Number(h) / scale;
            const v = bits[0]! + tail.next();
            bits[0] = v;
            if (bits[0] !== v || !Number.isFinite(f[0])) invalid();
            altitude[j] = f[0]!;
          }
        }
      const values: unknown = Array.isArray(extra) ? extra[index] : [];
      checkFields(values, n);
      base += n;
      index++;
      return {
        type,
        longitude: Float64Array.from(line, (p) => p[0]),
        latitude: Float64Array.from(line, (p) => p[1]),
        time,
        altitude,
        fields: values,
      };
    }),
  );
  if (withTime) clock.done();
  if (withAltitude) {
    alt.done();
    tail.done();
  }
  return result;
}

// Estimate delta cost and the cost of binary exceptions from a bounded sample.
// The chosen scale affects size only. Exact residuals are always retained.
function heightPrecision(values: Float64Array) {
  let best = 3,
    cost = Infinity;
  for (let digits = 0; digits <= 9; digits++) {
    const scale = 10 ** digits;
    let bytes = 0;
    for (
      let i = 0;
      i < values.length;
      i += Math.max(1, Math.floor(values.length / 64))
    ) {
      const x = values[i]!;
      if (!Number.isFinite(x)) continue;
      const n = Math.round(x * scale);
      const prev = values[i - 1] ?? 0;
      const d = Math.abs(
        n - (Number.isFinite(prev) ? Math.round(prev * scale) : 0),
      );
      bytes += Math.max(1, Math.ceil(Math.log2(2 * d + 2) / 7));
      if (!Number.isSafeInteger(n) || n / scale !== x) bytes += 5;
    }
    if (bytes < cost) {
      cost = bytes;
      best = digits;
    }
  }
  return best;
}

// Preserve decimal spelling, including trailing zeros. Other device formats
// are stored verbatim. Each segment has either two decimal columns or JSON.
function decimalPair(fields: SampleSegment["fields"]) {
  if (fields.length !== 1 || fields[0]!.field !== "GxTrackExtendedData") return;
  const a: string[] = [],
    b: string[] = [];
  for (const row of fields[0]!.rows) {
    if (!/^(?:0|[1-9]\d{0,5})\.\d{1,9},(?:0|[1-9]\d{0,5})\.\d{1,9}$/.test(row))
      return;
    const split = row.indexOf(",");
    a.push(row.slice(0, split));
    b.push(row.slice(split + 1));
  }
  return [a, b];
}
function encodeFields(segments: SampleSegment[]) {
  const pairs = segments.map((s) => decimalPair(s.fields));
  if (pairs.some((p) => !p))
    return asBytes(JSON.stringify(segments.map((s) => s.fields)));
  const bytes = [0];
  for (const pair of pairs) {
    const cols = pair!;
    for (const values of cols) {
      const precision = values.map((x) => x.length - 1 - x.indexOf("."));
      const scale = precision.reduce((a, b) => Math.max(a, b));
      bytes.push(scale);
      for (const p of precision) bytes.push(p);
      let prev = 0n;
      for (const [i, x] of values.entries()) {
        const n =
          BigInt(x.replace(".", "")) * 10n ** BigInt(scale - precision[i]!);
        put(bytes, n - prev);
        prev = n;
      }
    }
  }
  return Uint8Array.from(bytes);
}
function decodeFields(bytes: Uint8Array, lengths: number[]): unknown {
  if (bytes[0] !== 0) return json(bytes);
  const stream = reader(bytes.subarray(1));
  function column(n: number) {
    const scale = stream.byte();
    if (scale < 1 || scale > 9) invalid();
    const precision = Array.from({ length: n }, () => stream.byte());
    let value = 0n;
    return precision.map((p) => {
      if (p < 1 || p > scale) invalid();
      value += stream.next();
      if (value < 0n || value >= 1000000000000000n) invalid();
      const digits = String(value).padStart(scale + 1, "0");
      const dot = digits.length - scale;
      if (!/^0*$/.test(digits.slice(dot + p))) invalid();
      return digits.slice(0, dot) + "." + digits.slice(dot, dot + p);
    });
  }
  const result = lengths.map((n) => {
    const a = column(n),
      b = column(n);
    return [
      { field: "GxTrackExtendedData", rows: a.map((x, i) => x + "," + b[i]) },
    ];
  });
  stream.done();
  return result;
}
