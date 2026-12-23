import { AppError } from "../../domain/errors.js";
import type { EntrySnapshot, VersionRef } from "../../domain/track-version.js";
import { rawObject, transaction } from "./database.js";

import type {
  PublishRequest,
  PublishResult,
  SourceLinkRequest,
} from "./versions/model.js";
import { currentEntry } from "./versions/queries.js";
import { publishVersions } from "./versions/publish.js";
import { linkSources } from "./versions/sources.js";
import { restoreVersion, restoreGroup } from "./versions/restore.js";

export type {
  OperationKind,
  SegmentSource,
} from "../../domain/track-version.js";

export type {
  SourceLocation,
  PublishRequest,
  PublishResult,
} from "./versions/model.js";
export { archiveId, currentEntry, checkRef } from "./versions/queries.js";
export {
  insertOperation,
  insertVersion,
  insertPresentation,
  publishEntry,
  insertLocation,
} from "./versions/records.js";
export { publishVersions } from "./versions/publish.js";
export { addVersionedEntry } from "./versions/sources.js";

export class VersionStore {
  constructor(private readonly file: string) {}
  publish(request: PublishRequest, checkOwner?: () => void): PublishResult {
    return transaction(this.file, true, (db) => {
      checkOwner?.();
      return publishVersions(db, request);
    });
  }
  current(entryId: string): EntrySnapshot {
    return transaction(this.file, false, (db) => currentEntry(db, entryId));
  }
  history(entryId: string): unknown[] {
    return transaction(this.file, false, (db) =>
      db
        .prepare(
          "SELECT * FROM track_versions WHERE entry_id=? ORDER BY version_no",
        )
        .all(entryId),
    );
  }
  read(versionId: string): Uint8Array {
    return transaction(this.file, false, (db) => {
      const row = db
        .prepare("SELECT sha256 FROM track_versions WHERE id=?")
        .get(versionId) as { sha256: string } | undefined;
      if (!row) throw new AppError("USER_INPUT", "版本不存在");
      return rawObject(db, row.sha256);
    });
  }
  /** Supplement immutable historical versions without changing their bytes or the active view. */

  linkSources(request: SourceLinkRequest): PublishResult {
    return transaction(this.file, true, (db) => linkSources(db, request));
  }
  /** Content restore creates another version; later content versions remain available. */
  restoreVersion(
    archive: string,
    ref: VersionRef,
    targetVersion: string,
    targetPresentation: string,
    requestKey: string,
  ): PublishResult {
    return transaction(this.file, true, (db) => {
      return restoreVersion(
        db,
        archive,
        ref,
        targetVersion,
        targetPresentation,
        requestKey,
      );
    });
  }
  /** Restore every effect of an operation, guarded against intervening edits to any member. */
  restore(
    archive: string,
    operationId: string,
    requestKey: string,
    expected: VersionRef[],
    context:
      { preview_id: string; preview_sha256: string } | undefined = undefined,
    checkOwner?: () => void,
  ): PublishResult {
    return transaction(this.file, true, (db) => {
      checkOwner?.();
      return restoreGroup(
        db,
        archive,
        operationId,
        requestKey,
        expected,
        context,
      );
    });
  }
}
