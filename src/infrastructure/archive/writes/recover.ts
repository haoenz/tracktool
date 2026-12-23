import { unlinkSync } from "node:fs";
import path from "node:path";
import { AppError } from "../../../domain/errors.js";
import {
  exclusive,
  present,
  sameFile,
  syncDirectory,
} from "../../durable-files.js";
import { resolvePath } from "../../paths.js";
import { connect, rawObject } from "../database.js";
import { checkRef, currentEntry } from "../versions.js";
import type { FaultHook } from "./faults.js";

export async function recoverFiles(
  file: string,
  fault: FaultHook,
): Promise<number> {
  const db = connect(file, true);
  try {
    const operations = db
      .prepare("SELECT * FROM file_operations ORDER BY rowid")
      .all() as {
      id: string;
      operation: string;
      entry_id: string;
      sha256: string;
      source: string | null;
      target: string;
      expected_generation: number;
    }[];
    for (const op of operations) {
      const current = currentEntry(db, op.entry_id);
      checkRef(
        db,
        {
          ...current,
          generation: op.expected_generation,
          sha256: op.sha256,
        },
        true,
      );
      const raw = rawObject(db, op.sha256);
      exclusive(op.target, raw, true);
      await fault("target-durable");
      if (
        op.source &&
        resolvePath(op.source) !== resolvePath(op.target) &&
        present(op.source)
      ) {
        if (!sameFile(op.source, raw))
          throw new AppError(
            "USER_INPUT",
            `Source changed; retained for manual recovery: ${op.source}`,
          );
        unlinkSync(op.source);
        syncDirectory(path.dirname(op.source));
        await fault("source-removed");
      }
      db.prepare("DELETE FROM file_operations WHERE id=?").run(op.id);
    }

    db.exec("COMMIT");
    return operations.length;
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
