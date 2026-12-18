import type { XmlDocument } from "libxml2-wasm";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { withDocument } from "../xml/document.js";
import { readCheckedTrack } from "../xml/trackdata.js";
import { rawObject } from "./database.js";
import type {
  OperationKind,
  SegmentSource,
} from "../../domain/track-version.js";

type Checked = ReturnType<typeof readCheckedTrack>;

/** A legacy ZIP may contain opaque originals. Validation failures after XML parsing must propagate. */
export function withCheckedVersion<T>(
  path: string,
  raw: Uint8Array,
  read: (doc: XmlDocument, checked: Checked) => T,
  opaque?: (error: AppError) => T,
): T {
  let parsed = false;
  try {
    return withDocument(raw, (doc) => {
      parsed = true;
      return read(doc, readCheckedTrack(doc));
    });
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== "USER_INPUT")
      throw error;
    if (!parsed && opaque) return opaque(error);
    throw new AppError("USER_INPUT", path + "：" + error.message, {
      cause: error,
    });
  }
}

function segmentsOf({ data, samples }: Checked) {
  return data.tracks
    .flatMap((t) => t.segments)
    .map((geometry, i) => ({ geometry, ...samples[i]! }));
}
type Segment = ReturnType<typeof segmentsOf>[number];

/** Several cuts or journey outputs can refer to the same input. Cache only JS data for this transaction. */
export function sampleVerifier(
  db: Database.Database,
  kind: OperationKind,
  sourceVersion?: string,
) {
  const cache = new Map<string, Map<string, Segment>>();
  function originalSegments(version: string) {
    let segments = cache.get(version);
    if (!segments) {
      const rows = db
        .prepare(
          `SELECT v.sha256,s.segment_id FROM track_segments s
        JOIN track_versions v ON v.id=s.version_id WHERE s.version_id=? ORDER BY s.ordinal`,
        )
        .all(version) as { sha256: string; segment_id: string }[];
      if (!rows.length)
        throw new AppError("USER_INPUT", "找不到逐点数据的来源版本");
      const input = withDocument(rawObject(db, rows[0]!.sha256), (doc) =>
        segmentsOf(readCheckedTrack(doc)),
      );
      if (input.length !== rows.length)
        throw new AppError("USER_INPUT", "来源轨迹与分段清单不一致");
      segments = new Map(rows.map((r, i) => [r.segment_id, input[i]!]));
      cache.set(version, segments);
    }
    return segments;
  }

  return (checked: Checked, sources: SegmentSource[]) => {
    const outputs = segmentsOf(checked);
    // Drawing appends LineStrings in raw XML. Presentation order can interleave them.
    const drawnFrom =
      kind === "draw" && sourceVersion
        ? originalSegments(sourceVersion).size
        : outputs.length;
    if (kind === "draw" && drawnFrom >= outputs.length)
      throw new AppError("USER_INPUT", "补绘结果缺少新增片段");
    const offsets = new Map<number, number>();
    for (const source of sources) {
      if (source.evidence_kind !== "exact") continue;
      const { ordinal, source_version_id, source_segment_id } = source;
      const input = originalSegments(source_version_id).get(source_segment_id);
      if (!input) throw new AppError("USER_INPUT", "找不到逐点数据的来源段");
      const output = outputs[ordinal];
      const start = source.start ?? 0,
        end = source.end_exclusive ?? input.count;
      const offset = offsets.get(ordinal) ?? 0;
      if (
        !output ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end <= start ||
        end > input.count ||
        offset + end - start > output.count
      )
        throw new AppError("USER_INPUT", `第 ${ordinal + 1} 段的来源范围无效`);
      if (input.columns.length !== output.columns.length)
        throw new AppError(
          "USER_INPUT",
          `第 ${ordinal + 1} 段的逐点字段与来源不一致`,
        );
      const a = input.geometry,
        b = output.geometry;
      for (let i = start, j = offset; i < end; i++, j++) {
        const previousHeight = a.altitude?.[i] ?? NaN;
        const fillable =
          kind === "fill_altitude" &&
          (Number.isNaN(previousHeight) || previousHeight === 0);
        if (
          a.longitude[i] !== b.longitude[j] ||
          a.latitude[i] !== b.latitude[j] ||
          (!fillable && !Object.is(previousHeight, b.altitude?.[j] ?? NaN))
        )
          throw new AppError(
            "USER_INPUT",
            `第 ${ordinal + 1} 段第 ${j + 1} 个点的坐标与来源不一致`,
          );
      }
      for (const [index, column] of input.columns.entries()) {
        const target = output.columns[index]!;
        for (let i = start, j = offset; i < end; i++, j++) {
          if (
            column.field !== target.field ||
            column.rows[i] !== target.rows[j]
          )
            throw new AppError(
              "USER_INPUT",
              `第 ${ordinal + 1} 段第 ${j + 1} 个点的${column.field}与来源不一致`,
            );
        }
      }
      offsets.set(ordinal, offset + end - start);
    }
    for (const [ordinal, output] of outputs.entries()) {
      if (ordinal >= drawnFrom) {
        if (
          offsets.has(ordinal) ||
          output.geometry.kind !== "LineString" ||
          output.columns.length
        )
          throw new AppError("USER_INPUT", "补绘段只能包含坐标和可选高程");
        continue;
      }
      if (output.count !== offsets.get(ordinal))
        throw new AppError(
          "USER_INPUT",
          `第 ${ordinal + 1} 段的来源范围未覆盖全部轨迹点`,
        );
    }
  };
}
