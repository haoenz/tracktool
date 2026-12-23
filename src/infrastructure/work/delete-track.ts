import { AppError } from "../../domain/errors.js";
import type { KmlService } from "../../services/kml-service.js";
import type { WorkOutput, WorkRequest } from "../../shared/work.js";
import type { ArchiveClient } from "../archive/client.js";
import { deletionReceipt } from "../archive/deletion.js";
import { readTransaction } from "../archive/database.js";
import type { Context } from "../../services/context.js";

export async function deleteTrack(
  request: WorkRequest,
  database: string,
  ctx: Context,
  kml: KmlService,
  archive: ArchiveClient,
) {
  const { mode } = ctx;
  const o = request.options;
  const output: WorkOutput = { paths: [] };
  if (!o.deletion) throw new AppError("USER_INPUT", "删除需要固定的预览引用");
  const deletion = o.deletion;
  if (mode === "plan") {
    output.data = await kml.archiveOperation(ctx, {
      kind: "delete-preview",
      database,
      entry_id: deletion.expected.entry_id,
    });
  } else {
    try {
      output.data = await kml.archiveOperation(ctx, {
        kind: "delete",
        database,
        request: deletion,
      });
    } catch (error) {
      // A terminated worker may already have committed. Wait for it before reading the receipt.
      await archive.close();
      const receipt = readTransaction(database, (db) =>
        deletionReceipt(db, deletion),
      );
      if (!receipt) throw error;
      output.data = {
        message: "Track and its history deleted",
        deletion: receipt,
      };
    }
    output.committed = true;
  }
  return { output };
}
