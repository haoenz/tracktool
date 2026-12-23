import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { AppError } from "../../../domain/errors.js";
import { digest } from "../../durable-files.js";
import { canonical, hashJson, stableId } from "../identity.js";

import type { PublishRequest, PublishResult } from "./model.js";
import { checkRef, replay, requireArchive } from "./queries.js";
import {
  insertOperation,
  insertVersion,
  insertPresentation,
  publishEntry,
  insertLocation,
} from "./records.js";
import { prepareOutputs } from "./prepare.js";

/** Called inside one reserved transaction. All outputs and pointer changes commit together. */
export function publishVersions(
  db: Database.Database,
  request: PublishRequest,
): PublishResult {
  requireArchive(db, request.archive_id);
  if (!request.request_key || !request.outputs.length)
    throw new AppError("USER_INPUT", "操作缺少请求标识或输出");
  const digests = new Map<Uint8Array, string>();
  const hash = hashJson({
    ...request,
    outputs: request.outputs.map((o) => {
      if (o.kind !== "version") return o;
      const sha = digests.get(o.raw) ?? digest(o.raw);
      digests.set(o.raw, sha);
      return { ...o, raw: sha };
    }),
  });
  const previous = replay(db, request.request_key, hash);
  if (previous) return previous;
  const before = new Map(
    request.inputs.map((ref) => [ref.entry_id, checkRef(db, ref)]),
  );
  if (before.size !== request.inputs.length)
    throw new AppError("USER_INPUT", "操作输入重复");
  for (const ref of request.historical_inputs ?? []) {
    if (
      db
        .prepare(
          "SELECT 1 FROM file_operations f JOIN track_versions v ON v.entry_id=f.entry_id WHERE v.id=?",
        )
        .get(ref.version_id)
    )
      throw new AppError(
        "USER_INPUT",
        "历史来源存在未完成的文件操作；请先执行 archive recover",
      );
    if (
      !db
        .prepare("SELECT 1 FROM track_versions WHERE id=? AND sha256=?")
        .get(ref.version_id, ref.sha256)
    )
      throw new AppError("USER_INPUT", "历史来源缺失或已变化");
  }
  const operation = stableId(
      `${request.archive_id}:operation:${request.request_key}`,
    ),
    created = new Date().toISOString();
  const prepared = prepareOutputs(db, request, operation, digests, before);
  const result = {
    operation_id: operation,
    entries: prepared.map((p) => p.entry),
  };
  insertOperation(db, {
    id: operation,
    kind: request.kind,
    params: request.params,
    algorithm_version: request.algorithm_version,
    created_at: created,
    request_key: request.request_key,
    request_sha256: hash,
    result,
  });
  request.inputs.forEach((ref, index) =>
    db
      .prepare("INSERT INTO track_operation_inputs VALUES (?,?,?,?)")
      .run(operation, ref.version_id, "input", index),
  );
  (request.historical_inputs ?? []).forEach((ref, index) =>
    db
      .prepare("INSERT INTO track_operation_inputs VALUES (?,?,?,?)")
      .run(
        operation,
        ref.version_id,
        "historical",
        request.inputs.length + index,
      ),
  );
  const inputVersions = new Set(
    [...request.inputs, ...(request.historical_inputs ?? [])].map(
      (i) => i.version_id,
    ),
  );
  for (const {
    output,
    old,
    entry,
    manifest,
    presentation,
    analysis,
  } of prepared) {
    if (output.kind === "version") {
      const number = (
        db
          .prepare(
            "SELECT coalesce(max(version_no),0)+1 AS n FROM track_versions WHERE entry_id=?",
          )
          .get(entry.entry_id) as { n: number }
      ).n;
      insertVersion(
        db,
        entry,
        operation,
        created,
        output.raw,
        manifest!,
        output.origin ?? "derived",
        number,
        analysis,
      );
      for (const source of output.sources ?? []) {
        const segment = manifest!.segments[source.ordinal];
        if (!segment || !inputVersions.has(source.source_version_id))
          throw new AppError(
            "USER_INPUT",
            "片段来源必须引用操作输入和输出片段",
          );
        db.prepare(
          "INSERT INTO track_segment_sources VALUES (?,?,?,?,?,?,?,?,?,?)",
        ).run(
          randomUUID(),
          operation,
          entry.version_id,
          segment.segment_id,
          source.source_version_id,
          source.source_segment_id,
          source.start ?? null,
          source.end_exclusive ?? null,
          source.evidence_kind,
          canonical(source.evidence),
        );
      }
      if (output.location)
        insertLocation(db, entry, operation, output.location);
    }
    if (output.kind !== "state") {
      const imported =
        output.kind === "version" && manifest!.status === "ready"
          ? presentation
          : undefined;
      const settings = output.settings ??
        imported ?? {
          schema: 1,
          order: manifest!.segments.map((s) => s.segment_id),
          ignored: [],
          gaps: [],
        };
      insertPresentation(db, entry, operation, created, settings);
    }
    publishEntry(db, entry, old, operation);
  }
  return result;
}
