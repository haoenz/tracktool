import {
  EXPORT_FORMAT_OPTIONS,
  COMPRESSION_OPTIONS,
  exportEncoding,
  type ExportOptions as EncodingOptions,
  type CompressionPreset,
} from "../../shared/export-format.js";
import { TRACK_KINDS, TRACK_STYLES } from "../../shared/track-style.js";
import type { CollectionOptions } from "../../shared/collection-export.js";
import { useState, useEffect, type ReactNode } from "react";
import { Download } from "lucide-react";
import { Button } from "../components/controls/button.js";
import { Checkbox } from "../components/controls/checkbox.js";
import { Input } from "../components/ui/input.js";
import { Select } from "../components/controls/select.js";
import { RadioGroup } from "../components/controls/radio-group.js";
import { LightweightHelp, size } from "./lightweight-help.js";
import type { SelectedTrack } from "../../shared/map.js";
import type { useLocalExport } from "./local-export.js";
import { useWorkspace } from "../app/workspace.js";

type LocalPreview = {
  local: ReturnType<typeof useLocalExport>;
  onPreview?: (tracks?: SelectedTrack[]) => void;
};

function PreviewActions({
  local: { data },
  onPreview,
  reset,
}: LocalPreview & { reset: () => void }) {
  const [show, setShow] = useState(false);
  const { fit } = useWorkspace();
  useEffect(() => {
    if (!show || !data?.preview.length || !onPreview) return;
    onPreview(data.preview);
    return () => onPreview(undefined);
  }, [show, data, onPreview]);
  return (
    <div className="ml-2 flex flex-wrap gap-1">
      {onPreview && !!data?.preview.length && (
        <Button
          size="sm"
          variant="link"
          className="px-1"
          aria-pressed={show}
          onClick={() => {
            if (!show) fit(data.preview);
            setShow(!show);
          }}
        >
          {show ? "结束预览" : "在地图上预览"}
        </Button>
      )}
      <Button
        size="sm"
        variant="link"
        className="px-1"
        onClick={() => {
          reset();
        }}
      >
        不简化
      </Button>
    </div>
  );
}
function Simplification({
  local: { pending, data },
  tolerance,
  onChange,
}: Pick<LocalPreview, "local"> & {
  tolerance: number;
  onChange: (value: number) => void;
}) {
  const bytes = data?.files.reduce((sum, file) => sum + file.blob.size, 0);
  return (
    <div className="grid min-w-0 gap-1">
      <div className="flex items-center gap-2">
        <label
          htmlFor="collection-tolerance"
          className="settings-field-label shrink-0"
        >
          简化容差
        </label>
        <Input
          id="collection-tolerance"
          aria-label="轨迹简化容差（米）"
          type="range"
          min={0}
          max={100}
          step={0.5}
          value={tolerance}
          className="min-w-0 flex-1 border-0 px-0 shadow-none accent-primary"
          onChange={(e) => {
            const n = e.currentTarget.valueAsNumber;
            onChange(n);
          }}
        />
        <span className="text-sm tabular-nums">{tolerance} 米</span>
      </div>
      <p className="export-hint" role="status">
        {pending
          ? "正在本机生成…"
          : data
            ? `本机生成 · ${data.original.toLocaleString()} → ${data.kept.toLocaleString()} 点 · ${size(bytes ?? 0)}`
            : "本机数据不可用，将由服务端导出。"}
      </p>
      {data?.partial && (
        <p className="export-hint">
          地图仅预览代表片段，文件包含全部所选轨迹。
        </p>
      )}
    </div>
  );
}

export function ExportOptions({
  local,
  onPreview,
  zip,
  entries,
  busy,
  disabled,
  onExport,
  options,
  onOptionsChange,
  children,
}: LocalPreview & {
  zip: boolean;
  entries?: string[];
  busy: boolean;
  disabled: boolean;
  onExport: () => void;
  options: EncodingOptions & { collection?: CollectionOptions };
  onOptionsChange: (
    options: EncodingOptions & { collection?: CollectionOptions },
  ) => void;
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
            <label className="settings-field-label" htmlFor="export-format">
              格式
            </label>
            <Select
              id="export-format"
              aria-label="压缩包格式"
              value={encoding.format}
              options={EXPORT_FORMAT_OPTIONS}
              onChange={(format) => onOptionsChange({ ...options, format })}
            />
          </div>
          <div className="export-field">
            <span className="settings-field-label">压缩程度</span>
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
            <div className="export-flags">
              <div className="export-field">
                <div className="lightweight-field flex items-center">
                  <label
                    htmlFor="collection-lightweight"
                    className="settings-field-label cursor-pointer"
                  >
                    轻量化
                  </label>
                  {collection.rdpToleranceMeters ? (
                    <PreviewActions
                      local={local}
                      onPreview={onPreview}
                      reset={() =>
                        onOptionsChange({
                          collection: {
                            ...collection,
                            rdpToleranceMeters: undefined,
                          },
                        })
                      }
                    />
                  ) : collection.keepAltitude ? null : (
                    <LightweightHelp
                      busy={busy}
                      lightweight={!!collection.lightweight}
                      selection={{
                        categories: collection.categories,
                        entries,
                        omitEmptyCategories: collection.omitEmptyCategories,
                      }}
                    />
                  )}
                </div>
                <Checkbox
                  id="collection-lightweight"
                  checked={collection.lightweight ?? false}
                  onCheckedChange={(lightweight) =>
                    onOptionsChange({
                      collection: {
                        ...collection,
                        singlePlacemark: lightweight,
                        lightweight,
                        keepAltitude: undefined,
                        rdpToleranceMeters: undefined,
                      },
                    })
                  }
                />
              </div>
              {collection.lightweight && (
                <div className="export-field">
                  <label
                    className="settings-field-label cursor-pointer"
                    htmlFor="collection-altitude"
                  >
                    保留海拔
                  </label>
                  <Checkbox
                    id="collection-altitude"
                    checked={!!collection.keepAltitude}
                    onCheckedChange={(value) =>
                      onOptionsChange({
                        collection: {
                          ...collection,
                          keepAltitude: value || undefined,
                        },
                      })
                    }
                  />
                </div>
              )}
            </div>
            {collection.lightweight && !!collection.categories.length && (
              <Simplification
                local={local}
                tolerance={collection.rdpToleranceMeters ?? 0}
                onChange={(n) =>
                  onOptionsChange({
                    collection: {
                      ...collection,
                      rdpToleranceMeters: n || undefined,
                    },
                  })
                }
              />
            )}
            {!entries && (
              <div className="export-field export-categories">
                <span className="settings-field-label">类别</span>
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
            )}
          </fieldset>
        )
      )}
      {children}
      <div className="export-actions">
        <Button
          block
          variant="default"
          loading={busy}
          disabled={disabled}
          onClick={onExport}
        >
          <Download size={16} aria-hidden="true" />
          导出
        </Button>
      </div>
    </div>
  );
}
