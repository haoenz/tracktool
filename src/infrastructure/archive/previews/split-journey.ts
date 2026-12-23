import { memberDate, memberName } from "../../../domain/archive.js";
import { AppError } from "../../../domain/errors.js";
import type { EditPreview } from "../../../shared/track-edit.js";
import { XmlWorkers } from "../../xml/client.js";
import { readManifest } from "../../xml/manifest.js";
import { readTransaction } from "../database.js";
import { versionInput } from "../track-reader.js";
import type { PublishRequest } from "../versions.js";
import {
  type Artifact,
  type TargetRequest,
  type Operation,
  type Transform,
  type PreparedEdit,
  SPLIT_JOURNEY_ALGORITHM,
  checkArtifacts,
} from "./model.js";

export async function splitJourney(
  file: string,
  id: string,
  request: TargetRequest,
  op: Operation<"split_journey">,
  signal?: AbortSignal,
  transform?: Transform,
): Promise<PreparedEdit> {
  const artifacts: Artifact[] = [],
    changes: EditPreview["changes"] = [];
  if (request.sources.length)
    throw new AppError("USER_INPUT", "拆分行程不接受额外来源");
  const source = readTransaction(file, (db) =>
    versionInput(
      db,
      request.target.entry_id,
      request.target.version_id,
      request.target.presentation_id,
    ),
  );
  const ids = op.outputs.flatMap((o) => o.segment_ids),
    paths = op.outputs.map((o) => memberName(o.path));
  const segmentIds = new Set(source.settings.order);
  if (
    new Set(ids).size !== ids.length ||
    ids.length !== source.segments.length ||
    ids.some((id) => !segmentIds.has(id))
  )
    throw new AppError(
      "USER_INPUT",
      "每个段必须且只能分配到一个新行程；先内部断段再分配",
    );
  if (
    new Set(paths).size !== paths.length ||
    paths.some((p) => !p.toLowerCase().endsWith(".kml"))
  )
    throw new AppError("USER_INPUT", "新行程路径必须是不同的 KML 路径");
  readTransaction(file, (db) => {
    for (const p of paths) {
      memberDate(p, true);
      if (db.prepare("SELECT 1 FROM archive_entries WHERE path=?").get(p))
        throw new AppError("USER_INPUT", `轨迹路径已存在：${p}`);
    }
  });
  const publish: PublishRequest = {
    archive_id: request.archive_id,
    request_key: id,
    kind: "split_journey",
    algorithm_version: SPLIT_JOURNEY_ALGORITHM,
    params: { operation: op },
    inputs: [request.target],
    outputs: [
      {
        kind: "state",
        entry_id: request.target.entry_id,
        state: "superseded",
      },
    ],
  };
  const xml = new XmlWorkers(1, 0);
  const { raw, ...meta } = source;
  const { journeys } = await xml
    .run(
      raw,
      {
        kind: "split-journey",
        input: meta,
        outputs: op.outputs.map((o) => o.segment_ids),
        seed: `${request.archive_id}:${id}`,
      },
      signal,
    )
    .finally(() => xml.close());
  for (const [i, out] of op.outputs.entries()) {
    const result = journeys![i]!;
    const selected = new Set(out.segment_ids);
    const settings = {
      ...source.settings,
      order: out.segment_ids,
      ignored: source.settings.ignored.filter((s) => selected.has(s)),
      gaps: source.settings.gaps.filter(
        (e) => selected.has(e.from) && selected.has(e.to),
      ),
    };
    if (out.tag) {
      if (!transform) throw new AppError("USER_INPUT", "活动标签处理未初始化");
      const raw = await transform(result.raw, {
        kind: "set_tag",
        tag: out.tag,
      });
      const manifest = readManifest(raw, (i) => result.segments[i]!.segment_id);
      if (
        manifest.status !== "ready" ||
        manifest.segments.length !== result.segments.length ||
        manifest.segments.some(
          (seg, i) => seg.point_count !== result.segments[i]!.point_count,
        )
      )
        throw new AppError("USER_INPUT", "标签修改改变了轨迹片段");
      result.raw = raw;
    }
    publish.outputs.push({
      kind: "version",
      raw: result.raw,
      sources: result.sources,
      segment_ids: result.segments.map((s) => s.segment_id),
      source_kinds: Object.fromEntries(
        result.segments.map((s) => [s.ordinal, s.source_kind]),
      ),
      path: out.path,
      category: out.category,
      settings,
    });
    artifacts.push({
      ...result,
      settings,
      path: out.path,
      state: "active",
    });
    changes.push(result.changes);
    checkArtifacts(artifacts);
  }

  return { publish, artifacts, changes };
}
