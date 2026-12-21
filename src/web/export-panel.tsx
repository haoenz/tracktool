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
import { Download } from "lucide-react";
import { Button, Checkbox, Select, RadioGroup } from "./components/controls.js";
import { LightweightHelp } from "./lightweight-help.js";

export function ExportOptions({
  zip,
  entries,
  busy,
  disabled,
  onExport,
  options,
  onOptionsChange,
  children,
}: {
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
            <div className="export-field">
              <div className="lightweight-field flex items-center">
                <label
                  htmlFor="collection-lightweight"
                  className="settings-field-label cursor-pointer"
                >
                  轻量化
                </label>
                <LightweightHelp
                  busy={busy}
                  lightweight={!!collection.lightweight}
                  selection={{
                    categories: collection.categories,
                    entries,
                    omitEmptyCategories: collection.omitEmptyCategories,
                  }}
                />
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
                    },
                  })
                }
              />
            </div>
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
