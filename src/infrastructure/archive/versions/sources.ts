import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { Category } from "../../../domain/archive.js";
import { AppError } from "../../../domain/errors.js";
import type { EntryState } from "../../../domain/track-version.js";
import { digest } from "../../durable-files.js";
import { canonical, hashJson, stableId } from "../identity.js";

import type {
  PublishResult,
  SourceLocation,
  SourceLinkRequest,
} from "./model.js";
import { archiveId, currentEntry, replay, requireArchive } from "./queries.js";
import { insertOperation, insertLocation } from "./records.js";
import { publishVersions } from "./publish.js";

/** Import entry publication. A reserved historical path cannot silently acquire new bytes. */
export function addVersionedEntry(
  db: Database.Database,
  name: string,
  raw: Uint8Array,
  category: Category | null,
  location?: SourceLocation,
): { id: string; path: string; sha256: string; created: boolean } {
  const found = db
    .prepare("SELECT id,state FROM archive_entries WHERE path=?")
    .get(name) as { id: string; state: EntryState } | undefined;
  if (found) {
    const old = currentEntry(db, found.id);
    if (old.sha256 !== digest(raw) || old.state !== "active")
      throw new AppError("USER_INPUT", `轨迹路径冲突；源文件已保留：${name}`);
    return {
      id: old.entry_id,
      path: old.path,
      sha256: old.sha256,
      created: false,
    };
  }
  const entry = publishVersions(db, {
    archive_id: archiveId(db),
    request_key: randomUUID(),
    kind: "import",
    algorithm_version: "import-v1",
    params: {},
    inputs: [],
    outputs: [
      {
        kind: "version",
        raw,
        path: name,
        category,
        origin: "imported",
        ...(location ? { location } : {}),
      },
    ],
  }).entries[0]!;
  return {
    id: entry.entry_id,
    path: entry.path,
    sha256: entry.sha256,
    created: true,
  };
}

export function linkSources(
  db: Database.Database,
  request: SourceLinkRequest,
): PublishResult {
  requireArchive(db, request.archive_id);
  const hash = hashJson(request),
    prior = replay(db, request.request_key, hash);
  if (prior) return prior;
  if (
    !request.request_key ||
    (!request.locations.length && !request.lineage?.length)
  )
    throw new AppError("USER_INPUT", "补充来源信息需要提供依据");
  const operation = stableId(
      `${request.archive_id}:operation:${request.request_key}`,
    ),
    result = { operation_id: operation, entries: [] };
  insertOperation(db, {
    id: operation,
    kind: "source_link",
    params: {
      locations: request.locations,
      lineage: request.lineage ?? [],
    },
    algorithm_version: "source-link-v1",
    created_at: new Date().toISOString(),
    request_key: request.request_key,
    request_sha256: hash,
    result,
  });
  const inputs = new Set<string>();
  for (const item of request.locations) {
    const version = db
      .prepare("SELECT entry_id FROM track_versions WHERE id=? AND sha256=?")
      .get(item.version_id, item.sha256) as { entry_id: string } | undefined;
    if (!version) throw new AppError("USER_INPUT", "来源内容与存储版本不匹配");
    insertLocation(
      db,
      {
        ...currentEntry(db, version.entry_id),
        version_id: item.version_id,
        sha256: item.sha256,
      },
      operation,
      item.location,
    );
    inputs.add(item.version_id);
  }
  for (const { version_id, segment_id, source } of request.lineage ?? []) {
    db.prepare(
      "INSERT INTO track_segment_sources VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(
      randomUUID(),
      operation,
      version_id,
      segment_id,
      source.source_version_id,
      source.source_segment_id,
      source.start ?? null,
      source.end_exclusive ?? null,
      source.evidence_kind,
      canonical(source.evidence),
    );
    inputs.add(version_id);
    inputs.add(source.source_version_id);
  }
  [...inputs].forEach((v, i) =>
    db
      .prepare("INSERT INTO track_operation_inputs VALUES (?,?,?,?)")
      .run(operation, v, "source_link", i),
  );
  return result;
}
