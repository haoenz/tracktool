import type Database from "better-sqlite3";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ArchiveInput } from "../../domain/archive.js";
import { AppError } from "../../domain/errors.js";
import { MAX_KML_BYTES } from "../../domain/trackdata.js";
import type { ImportDuplicate } from "../../shared/work.js";
import { digest } from "../durable-files.js";
import { trackFingerprint } from "../xml/track-fingerprint.js";
import { rawObject } from "./database.js";

export type Decision =
  | { status: "new" | "conflict"; reason: string }
  | {
      status: "duplicate";
      reason: string;
      duplicate: ImportDuplicate;
      match: { id: string; active: boolean } | { index: number };
    };

type Version = {
  id: string;
  path: string;
  sha256: string;
  version_no: number;
  active: number;
  is_current: number;
  has_multiple_versions: number;
};

export type PreviewTag = { path: string; tag: string; sha256: string };

export function readPushSource(source: string, sha256: string) {
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.size > MAX_KML_BYTES)
    throw new AppError("USER_INPUT", `入库源文件无效或过大：${source}`);
  const bytes = readFileSync(source);
  if (digest(bytes) !== sha256)
    throw new AppError("USER_INPUT", `Source changed: ${source}`);
  return bytes;
}

function batchDuplicate(first: ArchiveInput, index: number): Decision {
  const filename = path.basename(first.member);
  return {
    status: "duplicate",
    reason: `与本批次的「${filename}」重复`,
    duplicate: { kind: "batch", filename },
    match: { index },
  };
}

function archiveDuplicate(existing: Version): Decision {
  const filename = path.basename(existing.path);
  const version = existing.is_current
    ? "当前版本"
    : `历史版本（第 ${existing.version_no} 版）`;
  return {
    status: "duplicate",
    reason: `与「${filename}」的${version}重复`,
    duplicate: {
      kind: existing.is_current ? "current" : "history",
      filename,
      version: existing.version_no,
      hasMultipleVersions: !!existing.has_multiple_versions,
    },
    match: { id: existing.id, active: !!existing.active },
  };
}

// Prefer an active current version when a restored or shared object has several owners.
const versions = `SELECT e.id,e.path,v.sha256,v.version_no,e.state='active' AS active,
       (e.state='active' AND e.current_version_id=v.id) AS is_current,
       EXISTS(SELECT 1 FROM track_versions other
              WHERE other.entry_id=v.entry_id AND other.id<>v.id) AS has_multiple_versions
     FROM track_versions v JOIN archive_entries e ON e.id=v.entry_id`;

export function planPush(
  db: Database.Database,
  entries: readonly ArchiveInput[],
  checkCancellation: () => void = () => {},
  previewTags: readonly PreviewTag[] = [],
): Decision[] {
  const byContent = db.prepare<[string], Version>(
    `${versions} WHERE v.sha256=?
     ORDER BY is_current DESC,active DESC,e.path,v.version_no DESC LIMIT 1`,
  );
  const byPath = db.prepare<[string], Version>(
    `${versions} WHERE e.path=? ORDER BY is_current DESC,v.version_no DESC`,
  );
  const tags = new Map(previewTags.map((change) => [change.path, change]));
  const fingerprints = new Map<string, string | undefined>();
  function fingerprint(sha256: string, input?: ArchiveInput) {
    if (!fingerprints.has(sha256)) {
      checkCancellation();
      // In a web preview the tag is still pending and the file has its original digest.
      const change = input && tags.get(input.source);
      const raw = input
        ? readPushSource(input.source, change?.sha256 ?? sha256)
        : rawObject(db, sha256);
      fingerprints.set(sha256, trackFingerprint(raw, change?.tag));
    }
    return fingerprints.get(sha256);
  }

  const accepted = new Map<string, number>();
  const paths = new Map<string, number>();
  return entries.map((input, index): Decision => {
    checkCancellation();
    const { member, sha256 } = input;
    const first = accepted.get(sha256);
    if (first !== undefined) return batchDuplicate(entries[first]!, first);
    const existing = byContent.get(sha256);
    if (existing) return archiveDuplicate(existing);

    const prior = paths.get(member);
    const candidates = prior === undefined ? byPath.all(member) : [];
    if (prior !== undefined || candidates.length) {
      const key = fingerprint(sha256, input);
      if (key && prior !== undefined) {
        const other = entries[prior]!;
        if (key === fingerprint(other.sha256, other))
          return batchDuplicate(other, prior);
      }
      if (key) {
        const match = candidates.find((v) => fingerprint(v.sha256) === key);
        if (match) return archiveDuplicate(match);
      }
      return {
        status: "conflict",
        reason: "已有同名轨迹，但内容不同；请修改名称或移除此文件",
      };
    }
    // A skipped file never reserves its proposed destination.
    accepted.set(sha256, index);
    paths.set(member, index);
    return { status: "new", reason: "新增轨迹" };
  });
}
