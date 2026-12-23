import { resolveApiKey, tagMap } from "../../domain/config.js";
import { AppError } from "../../domain/errors.js";
import type { ConfigStore } from "../../services/ports.js";
import type { TaskLease } from "../../services/work-ports.js";
import type { WorkRequest } from "../../shared/work.js";
import { ArchiveClient } from "../archive/client.js";
import { readTransaction } from "../archive/database.js";
import { EditError, editReceipt } from "../archive/edit-receipt.js";
import type { EditPreviews } from "../archive/edit-previews.js";
import { GoogleElevation } from "../elevation.js";
import { XmlWorkers } from "../xml/client.js";

export async function runTrackEdit(
  request: WorkRequest,
  file: string,
  edits: EditPreviews,
  store: ConfigStore,
  envKey: string | undefined,
  signal: AbortSignal,
  lease?: TaskLease,
) {
  if (request.operation === "track:preview") {
    const p = request.options.trackPreview!;
    return {
      output: {
        paths: [],
        data: await edits.create(
          file,
          p.id,
          p.request,
          signal,
          async (raw, operation) => {
            const config = await store.load();
            const xml = new XmlWorkers();
            try {
              if (operation.kind === "set_tag") {
                if (!tagMap(config).has(operation.tag))
                  throw new AppError(
                    "USER_INPUT",
                    "未知活动标签，请刷新后重新选择",
                  );
                const result = await xml.run(
                  raw,
                  {
                    kind: "edit",
                    operation: {
                      kind: "set-tag",
                      tag: operation.tag,
                      create: true,
                    },
                  },
                  signal,
                );
                return Buffer.from(result.edit!.outputs[0]!.xml);
              }
              const locations = (
                await xml.run(
                  raw,
                  { kind: "edit", operation: { kind: "altitude-targets" } },
                  signal,
                )
              ).edit!.locations!;
              if (!locations.length) return raw;
              const values = await new GoogleElevation().get(
                locations,
                resolveApiKey(config, envKey),
                signal,
              );
              const result = await xml.run(
                raw,
                {
                  kind: "edit",
                  operation: { kind: "altitude-apply", values },
                },
                signal,
              );
              return Buffer.from(result.edit!.outputs[0]!.xml);
            } finally {
              await xml.close();
            }
          },
        ),
      },
    };
  }
  if (!lease) throw new AppError("TOOL", "编辑提交缺少任务租约");
  if (file !== request.archive)
    throw new EditError("SOURCE_CHANGED", "轨迹库已切换");
  const client = new ArchiveClient(),
    input = request.options.trackApply!;
  const data = await client
    .applyEdit(file, { stateFile: edits.file, input, lease }, signal)
    .finally(() => client.close())
    .catch((error: unknown) => {
      if (error instanceof AppError && error.code === "USER_INPUT") throw error;
      // Cancellation may terminate a worker after COMMIT but before its reply.
      const prior = readTransaction(file, (db) => editReceipt(db, input));
      if (!prior) throw error;
      return prior;
    });
  return { output: { paths: [], committed: true, data } };
}
