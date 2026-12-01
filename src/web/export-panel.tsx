import {
  EXPORT_FORMAT_OPTIONS,
  COMPRESSION_OPTIONS,
  exportEncoding,
  type ExportOptions as EncodingOptions,
  type CompressionPreset,
} from "../shared/export-format.js";
import { TRACK_KINDS, TRACK_STYLES } from "../shared/track-style.js";
import type { CollectionOptions } from "../shared/collection-export.js";
import type { ReactNode } from "react";
import { Check, CircleAlert, Download, LoaderCircle } from "lucide-react";
import {
  Button,
  Checkbox,
  InputNumber,
  Progress,
  Select,
  RadioGroup,
} from "./components/controls.js";
import type { WorkTask } from "../shared/work.js";
import { SlowLoadingHint } from "./components/loading-feedback.js";

export function ExportOptions({
  zip,
  busy,
  disabled,
  onExport,
  options,
  onOptionsChange,
  onToleranceValidityChange,
  children,
}: {
  zip: boolean;
  busy: boolean;
  disabled: boolean;
  onExport: () => void;
  options: EncodingOptions & { collection?: CollectionOptions };
  onOptionsChange: (
    options: EncodingOptions & { collection?: CollectionOptions },
  ) => void;
  onToleranceValidityChange: (valid: boolean) => void;
  children?: ReactNode;
}) {
  const encoding = exportEncoding(options);
  const collection = options.collection;
  return (
    <div className="export-options">
      {zip ? (
        <fieldset disabled={busy} className="mt-3 grid min-w-0 gap-3">
          <legend className="sr-only">压缩包选项</legend>
          <div className="export-field">
            <label htmlFor="export-format">格式</label>
            <Select
              id="export-format"
              aria-label="压缩包格式"
              value={encoding.format}
              options={EXPORT_FORMAT_OPTIONS}
              onChange={(format) => onOptionsChange({ ...options, format })}
            />
          </div>
          <div className="export-field">
            <span>压缩程度</span>
            <RadioGroup
              aria-label="压缩程度"
              variant="segmented"
              className="flex-nowrap"
              value={encoding.compression}
              options={COMPRESSION_OPTIONS}
              onValueChange={(compression) =>
                onOptionsChange({
                  ...options,
                  compression: compression as CompressionPreset,
                })
              }
            />
          </div>
          {encoding.compression !== "extreme" && (
            <p className="export-hint" aria-live="polite">
              {encoding.compression === "normal"
                ? "兼顾压缩速度和文件大小。"
                : encoding.format === "tar-xz"
                  ? "不压缩，输出 TAR 文件。"
                  : "不压缩文件内容，仅打包为 ZIP。"}
            </p>
          )}
        </fieldset>
      ) : (
        collection && (
          <fieldset disabled={busy} className="mt-3 grid min-w-0 gap-3">
            <legend className="sr-only">聚合 KML 选项</legend>
            <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <Checkbox
                checked={collection.singlePlacemark}
                onCheckedChange={(singlePlacemark) =>
                  onOptionsChange({
                    collection: { ...collection, singlePlacemark },
                  })
                }
              >
                单个Placemark
              </Checkbox>
              {collection.singlePlacemark && (
                <Checkbox
                  checked={collection.includePlacemarkSamples ?? false}
                  onCheckedChange={(includePlacemarkSamples) =>
                    onOptionsChange({
                      collection: { ...collection, includePlacemarkSamples },
                    })
                  }
                >
                  包含地标逐点数据
                </Checkbox>
              )}
            </div>
            <div className="export-field">
              <label htmlFor="collection-rdp-tolerance">
                轨迹简化容差（米）
              </label>
              <div className="w-24">
                <InputNumber
                  id="collection-rdp-tolerance"
                  min={0}
                  value={collection.rdpToleranceMeters ?? 0}
                  onValidityChange={onToleranceValidityChange}
                  onChange={(value) =>
                    onOptionsChange({
                      collection: {
                        ...collection,
                        rdpToleranceMeters: value ?? 0,
                      },
                    })
                  }
                />
              </div>
            </div>
            <div className="export-field export-categories">
              <span>类别</span>
              <div
                role="group"
                aria-label="类别"
                className="flex flex-wrap justify-end gap-x-2"
              >
                {TRACK_KINDS.map((kind) => (
                  <Checkbox
                    key={kind}
                    checked={collection.categories.includes(kind)}
                    onCheckedChange={(checked) =>
                      onOptionsChange({
                        collection: {
                          ...collection,
                          categories: checked
                            ? [...collection.categories, kind]
                            : collection.categories.filter(
                                (item) => item !== kind,
                              ),
                        },
                      })
                    }
                  >
                    {TRACK_STYLES[kind].label}
                  </Checkbox>
                ))}
              </div>
            </div>
          </fieldset>
        )
      )}
      {children}
      <div className="export-actions">
        <Button
          block
          variant="default"
          disabled={disabled || busy}
          onClick={onExport}
        >
          <Download size={16} aria-hidden="true" />
          导出
        </Button>
      </div>
    </div>
  );
}

export function ExportResult({
  task,
  busy,
  processing,
  onCancel,
  onDownload,
  onRefresh,
  children,
}: {
  task: WorkTask;
  busy: boolean;
  processing: boolean;
  onCancel: () => void;
  onDownload: (index: number, name: string) => void;
  onRefresh: () => void;
  children?: ReactNode;
}) {
  const active = ["queued", "running"].includes(task.status);
  const preparing =
    processing && task.mode === "plan" && task.status === "succeeded";
  const complete = task.mode === "apply" && task.status === "succeeded";
  const pending = active || preparing;
  const Icon = pending ? LoaderCircle : complete ? Check : CircleAlert;
  const allDownloaded =
    !!task.output?.paths.length &&
    task.output.paths.every((_, index) =>
      task.downloadedFiles?.includes(index),
    );
  const title = pending
    ? task.mode === "plan"
      ? "正在准备导出…"
      : "正在生成文件…"
    : complete
      ? allDownloaded
        ? "下载完成"
        : "导出完成"
      : task.status === "cancelled"
        ? "导出已取消"
        : task.status === "partial"
          ? "部分导出失败"
          : task.status === "interrupted"
            ? "导出已中断"
            : "导出失败";
  const files = task.mode === "apply" && !active ? task.output?.paths : [];
  return (
    <section className="export-result task-detail" aria-label="导出结果">
      <div className="export-result-heading" role="status">
        <Icon
          size={18}
          className={pending ? "animate-spin" : undefined}
          aria-hidden="true"
        />
        <h3>{title}</h3>
      </div>
      <SlowLoadingHint active={pending} task={task.id}>
        导出仍在进行中，文件数量、大小和压缩程度会影响耗时；可取消导出。
      </SlowLoadingHint>
      {active && task.progress.total > 0 && (
        <Progress
          percent={Math.round(
            (task.progress.completed / task.progress.total) * 100,
          )}
          status="active"
          format={() => `${task.progress.completed} / ${task.progress.total}`}
        />
      )}
      {children}
      {files?.map((file, index) => {
        const name = file.split(/[\\/]/).at(-1)!;
        return (
          <div className="export-file" key={file}>
            <span>{name}</span>
            {task.downloadedFiles?.includes(index) ? (
              <span className="export-hint">已下载</span>
            ) : !task.exportsCleaned ? (
              <Button
                size="sm"
                disabled={processing || busy}
                onClick={() => onDownload(index, name)}
              >
                <Download size={14} aria-hidden="true" />
                下载
              </Button>
            ) : (
              <span className="export-hint">已清理</span>
            )}
          </div>
        );
      })}
      {task.exportsCleaned && (
        <p className="export-hint">临时文件已清理，需要时请重新导出。</p>
      )}
      {active && (
        <Button size="sm" loading={busy} onClick={onCancel}>
          取消导出
        </Button>
      )}
      <details className="export-details">
        <summary>查看执行详情</summary>
        <p className="export-hint">
          {new Date(task.createdAt).toLocaleString()}
        </p>
        {task.output?.data !== undefined && (
          <pre className="work-output">
            {typeof task.output.data === "string"
              ? task.output.data
              : JSON.stringify(task.output.data, null, 2)}
          </pre>
        )}
        {task.result && (
          <pre className="work-output">
            {JSON.stringify(task.result, null, 2)}
          </pre>
        )}
        <div className="work-log">
          {task.events
            .filter((event) => event.event.type === "log")
            .map(({ sequence, event }) => (
              <div key={sequence}>
                {event.type === "log" ? event.message : ""}
              </div>
            ))}
        </div>
        <Button size="sm" onClick={onRefresh}>
          刷新状态
        </Button>
      </details>
    </section>
  );
}
