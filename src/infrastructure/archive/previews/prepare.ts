import type { XmlPort } from "../../../services/ports.js";
import { AppError, checkCancelled } from "../../../domain/errors.js";
import type { EditRequest, EntrySnapshot } from "../../../shared/track-edit.js";
import { digest } from "../../durable-files.js";
import { readTransaction } from "../database.js";
import { prepareSegmentEdit } from "../segment-editor.js";
import { archiveId, checkRef } from "../versions.js";
import {
  type Manifest,
  type Transform,
  type PreparedEdit,
  checkArtifacts,
  fail,
} from "./model.js";
import { editProperties } from "./properties.js";
import { restoreGroup, restoreVersion } from "./restore.js";
import { splitJourney } from "./split-journey.js";

async function prepareOperation(
  file: string,
  id: string,
  request: EditRequest,
  before: EntrySnapshot[],
  xml: XmlPort,
  signal?: AbortSignal,
  transform?: Transform,
): Promise<PreparedEdit> {
  if (request.operation.kind === "restore_group")
    return restoreGroup(file, request.operation.operation_id, before);
  if (!("target" in request)) throw new Error("缺少编辑目标");
  if (before[0]!.state !== "active")
    throw new AppError(
      "USER_INPUT",
      "请通过撤销原操作组恢复非活动行程，避免新旧行程同时展示",
    );
  const op = request.operation;

  const entry = before[0]!;
  switch (op.kind) {
    case "set_tag":
    case "fill_altitude":
      return editProperties(
        file,
        id,
        request,
        op,
        entry,
        xml,
        signal,
        transform,
      );
    case "restore_version":
      return restoreVersion(file, id, request, op, entry);
    case "split_journey":
      return splitJourney(file, id, request, op, xml, signal, transform);
  }
  const prepared = await prepareSegmentEdit(
    file,
    {
      archive_id: request.archive_id,
      request_key: id,
      target: request.target,
      sources: request.sources,
      operation: op,
    },
    signal,
    xml,
  );

  return {
    publish: prepared.publish,
    artifacts: [{ ...prepared.result, path: entry.path, state: "active" }],
    changes: [prepared.result.changes],
  };
}

export async function preparePreview(
  file: string,
  id: string,
  request: EditRequest,
  now: () => number,
  xml: XmlPort,
  signal?: AbortSignal,
  transform?: Transform,
) {
  const before = readTransaction(file, (db) => {
    if (archiveId(db) !== request.archive_id)
      fail("SOURCE_CHANGED", "轨迹库已切换");
    return "target" in request
      ? [checkRef(db, request.target)]
      : request.operation.expected.map((ref) => checkRef(db, ref));
  });

  const { publish, artifacts, changes, altitude } = await prepareOperation(
    file,
    id,
    request,
    before,
    xml,
    signal,
    transform,
  );
  checkCancelled(signal);
  checkArtifacts(artifacts);
  // Recheck targets after asynchronous XML work; unrelated archive revisions do not invalidate a preview.
  readTransaction(file, (db) => {
    if (archiveId(db) !== request.archive_id)
      fail("SOURCE_CHANGED", "轨迹库已切换");
    for (const ref of before) checkRef(db, ref);
  });
  const objects = artifacts.map((a) => ({
    sha256: digest(a.raw),
    size: a.raw.length,
  }));
  const objectIndices = new Map(
    artifacts.map((artifact, index) => [artifact.raw, index]),
  );
  const wire = publish
    ? {
        ...publish,
        outputs: publish.outputs.map((o) => {
          if (o.kind !== "version") return o;
          const { raw, ...rest } = o;
          const object = objectIndices.get(raw);
          if (object === undefined) throw new Error("缺少预览产物");
          return { ...rest, object };
        }),
      }
    : undefined;
  const manifest: Manifest = {
    preview_id: id,
    archive_id: request.archive_id,
    created_at: new Date(now()).toISOString(),
    expires_at: new Date(now() + 86400000).toISOString(),
    algorithm_version: "edit-preview-v2",
    request,
    operation: request.operation,
    before,
    outputs: artifacts.map((a, i) => ({
      path: a.path,
      state: a.state,
      sha256: objects[i]!.sha256,
      segments: a.segments,
      settings: a.settings,
    })),
    changes,
    ...(altitude ? { altitude } : {}),
    objects,
    ...(wire ? { publish: wire } : {}),
  };

  return { manifest, artifacts };
}
