import { AppError } from "../../../domain/errors.js";
import { missingAltitudePoints } from "../../../domain/trackdata.js";
import type { EditPreview, EntrySnapshot } from "../../../shared/track-edit.js";
import { XmlWorkers } from "../../xml/client.js";
import { readManifest } from "../../xml/manifest.js";
import { readTransaction } from "../database.js";
import { versionInput } from "../track-reader.js";
import type { PublishRequest } from "../versions.js";
import {
  type TargetRequest,
  type Operation,
  type Transform,
  type PreparedEdit,
  noChanges,
} from "./model.js";

export async function editProperties(
  file: string,
  id: string,
  request: TargetRequest,
  op: Operation<"set_tag" | "fill_altitude">,
  entry: EntrySnapshot,
  signal?: AbortSignal,
  transform?: Transform,
): Promise<PreparedEdit> {
  let altitude: EditPreview["altitude"];
  if (!transform || request.sources.length)
    throw new AppError("USER_INPUT", "轨迹属性编辑未初始化或包含额外来源");
  const source = readTransaction(file, (db) =>
    versionInput(
      db,
      request.target.entry_id,
      request.target.version_id,
      request.target.presentation_id,
    ),
  );
  const raw = await transform(source.raw, op);
  if (op.kind === "fill_altitude") {
    const xml = new XmlWorkers(1, 0);
    try {
      const countMissing = async (bytes: Uint8Array) => {
        const data = (
          await xml.run(
            bytes,
            { kind: "tracks", source: "altitude-summary" },
            signal,
          )
        ).tracks!;
        return missingAltitudePoints(
          data.tracks.flatMap((track) => track.segments),
        );
      };
      const before = await countMissing(source.raw),
        remaining = await countMissing(raw);
      altitude = { filled: Math.max(0, before - remaining), remaining };
    } finally {
      await xml.close();
    }
  }

  const manifest = readManifest(
    raw,
    (i) => source.segments[i]?.segment_id ?? `unexpected-${i}`,
  );
  if (
    manifest.status !== "ready" ||
    manifest.segments.length !== source.segments.length ||
    manifest.segments.some(
      (s, i) => s.point_count !== source.segments[i]!.point_count,
    )
  )
    throw new AppError("USER_INPUT", "属性编辑意外改变了轨迹分段或点数");
  const segments = manifest.segments.map((s, i) => ({
    ...s,
    source_kind: source.segments[i]!.source_kind,
  }));
  const publish: PublishRequest = {
    archive_id: request.archive_id,
    request_key: id,
    kind: op.kind,
    algorithm_version: "track-properties-v1",
    params: { operation: op },
    inputs: [request.target],
    outputs: [
      {
        kind: "version",
        entry_id: request.target.entry_id,
        path: entry.path,
        category: entry.category,
        raw,
        segment_ids: segments.map((s) => s.segment_id),
        source_kinds: Object.fromEntries(
          segments.map((s) => [s.ordinal, s.source_kind]),
        ),
        settings: source.settings,
        sources: segments.map((s) => ({
          ordinal: s.ordinal,
          source_version_id: request.target.version_id,
          source_segment_id: s.segment_id,
          start: 0,
          end_exclusive: s.point_count,
          evidence_kind: "exact" as const,
          evidence: { operation: op.kind },
        })),
      },
    ],
  };

  return {
    publish,
    altitude,
    artifacts: [
      {
        raw,
        segments,
        settings: source.settings,
        path: entry.path,
        state: "active",
      },
    ],
    changes: [noChanges()],
  };
}
