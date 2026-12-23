import { useState } from "react";
import {
  Check,
  CircleAlert,
  CircleMinus,
  Ellipsis,
  FileUp,
  Info,
  LoaderCircle,
  RotateCcw,
  X,
} from "lucide-react";
import { Button } from "../components/controls/button.js";
import {
  Dialog,
  DialogContent,
  DialogTrigger,
} from "../components/ui/dialog.js";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../components/ui/popover.js";
import { importError } from "./import-error.js";
import { useWorkspace } from "../app/workspace.js";
import type { ImportDuplicate } from "../../shared/work.js";
import type { PublicConfig } from "../../shared/contracts.js";
import { type Row, stages, completed } from "./import-rows.js";
import type { ImportBatch } from "./use-import-batch.js";
import { ImportOptions } from "./import-options.js";

const working = (row: Row) =>
  ["uploading", "reading", "saving"].includes(row.stage);
const size = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.ceil(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
function DuplicateInfo({ match }: { match: ImportDuplicate }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="查看重复详情"
          title="查看重复详情"
        >
          <Info className="size-3.5" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="重复详情"
        collisionPadding={12}
        className="max-w-[calc(100vw-24px)] p-3 text-sm"
      >
        <p className="font-medium wrap-anywhere">{match.filename}</p>
        {(match.kind === "batch" || match.hasMultipleVersions) && (
          <p className="mt-1 text-xs text-muted-foreground">
            {match.kind === "batch"
              ? "本批次文件"
              : `第 ${match.version} 版 · ${match.kind === "current" ? "当前版本" : "历史版本"}`}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function ImportFiles({
  batch,
  config,
}: {
  batch: ImportBatch;
  config?: PublicConfig;
}) {
  const { rows, locked, change, remove, check } = batch;
  const workspace = useWorkspace();
  const [editSession, setEditSession] = useState(0);
  return (
    <section aria-label="上传文件列表" className="import-files">
      {rows.map((row) => {
        const failure = importError(
          row.error,
          row.result?.status === "conflict",
        );
        return (
          <article
            key={row.id}
            className="import-file"
            aria-label={row.file.name}
            data-stage={row.stage}
          >
            <div className="import-file-main">
              <span className="import-state-icon" aria-hidden="true">
                {working(row) ? (
                  <LoaderCircle className="animate-spin" />
                ) : row.stage === "duplicate" ? (
                  <CircleMinus />
                ) : row.stage === "done" ? (
                  <Check />
                ) : ["error", "uncertain"].includes(row.stage) ? (
                  <CircleAlert />
                ) : (
                  <FileUp />
                )}
              </span>
              <div className="import-file-info">
                <strong title={row.name}>{row.name}</strong>
                <div className="import-file-meta">
                  <span className="w-[9ch] shrink-0 text-right font-mono whitespace-nowrap">
                    {size(row.file.size)}
                  </span>
                  {(row.tag ?? row.result?.tag) && (
                    <span className="import-category">
                      {row.tag ?? row.result!.tag}
                    </span>
                  )}
                  <span className="inline-flex items-center">
                    {row.stage === "uploading"
                      ? `上传中 ${row.progress}%`
                      : row.stage === "error"
                        ? failure.label
                        : stages[row.stage]}
                    {row.stage === "duplicate" && row.result?.duplicate && (
                      <DuplicateInfo match={row.result.duplicate} />
                    )}
                  </span>
                </div>
              </div>
              <div className="import-row-actions">
                {completed(row) ? (
                  row.result?.entryId &&
                  workspace.showTrack && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={locked}
                      onClick={() =>
                        workspace.showTrack?.(row.result!.entryId!)
                      }
                    >
                      查看轨迹
                    </Button>
                  )
                ) : (
                  <>
                    {["error", "cancelled"].includes(row.stage) && (
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={locked}
                        title="重试"
                        aria-label={`重试 ${row.file.name}`}
                        onClick={() => void check([row.id])}
                      >
                        <RotateCcw aria-hidden="true" />
                      </Button>
                    )}
                    <Dialog
                      onOpenChange={(open) => {
                        // Reset drafts even if the previous close animation is still running.
                        if (open) setEditSession((value) => value + 1);
                      }}
                    >
                      <DialogTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={locked}
                          aria-label={`${row.file.name} 更多操作`}
                        >
                          <Ellipsis aria-hidden="true" />
                        </Button>
                      </DialogTrigger>
                      <DialogContent
                        aria-describedby={undefined}
                        className="import-options-dialog translate-x-0 translate-y-0 sm:-translate-x-1/2 sm:-translate-y-1/2"
                      >
                        <ImportOptions
                          key={editSession}
                          row={row}
                          config={config}
                          detail={failure.detail}
                          onSave={(patch) => change(row.id, patch)}
                        />
                      </DialogContent>
                    </Dialog>
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={locked}
                      title="移除文件"
                      aria-label={`移除 ${row.file.name}`}
                      onClick={() => remove(row.id)}
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </>
                )}
              </div>
            </div>
            {row.stage === "uploading" && (
              <progress
                className="import-progress"
                value={row.progress}
                max={100}
                aria-label={`${row.file.name} 上传进度`}
              />
            )}
          </article>
        );
      })}
    </section>
  );
}
