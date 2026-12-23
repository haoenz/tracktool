import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { Alert } from "../components/controls/alert.js";
import { Button } from "../components/controls/button.js";
import { readConfig } from "../api/api.js";
import { useWorkspace } from "../app/workspace.js";
import { SlowLoadingHint } from "../components/loading-feedback.js";
import { useImportBatch } from "./use-import-batch.js";
import { ImportFiles } from "./import-files.js";

export function ImportPanel() {
  const workspace = useWorkspace();
  const config = useQuery({
    queryKey: ["config"],
    queryFn: () => readConfig(),
  });
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  const batch = useImportBatch();
  const {
    input,
    rows,
    error,
    locked,
    choose,
    summary,
    running,
    checking,
    stopping,
    uncertain,
    unresolved,
    showCancel,
    hasPlan,
    ready,
    cancelCheck,
    confirmImport,
    applying,
    imported,
  } = batch;
  return (
    <div className="import-panel" data-empty={rows.length === 0}>
      {error && <Alert type="error" title={error} />}
      <input
        ref={input}
        className="sr-only"
        tabIndex={-1}
        type="file"
        accept=".kml"
        multiple
        aria-label="上传输入文件"
        disabled={locked}
        onChange={(event) => choose(event.target.files)}
      />
      <div
        className={`import-dropzone${rows.length ? " compact" : ""}${dragging ? " dragging" : ""}`}
        aria-disabled={locked}
        onDragEnter={(event) => {
          event.preventDefault();
          if (!locked && event.dataTransfer.types.includes("Files")) {
            dragDepth.current++;
            setDragging(true);
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          event.dataTransfer.dropEffect = locked ? "none" : "copy";
        }}
        onDragLeave={(event) => {
          event.preventDefault();
          if (--dragDepth.current <= 0) {
            dragDepth.current = 0;
            setDragging(false);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          dragDepth.current = 0;
          setDragging(false);
          choose(event.dataTransfer.files);
        }}
      >
        <Upload className="import-upload-icon" aria-hidden="true" />
        <div>
          {rows.length > 0 && <strong>添加更多轨迹</strong>}
          <span>支持格式：.kml</span>
        </div>
        <Button
          variant={rows.length ? "outline" : "default"}
          disabled={locked}
          onClick={() => input.current?.click()}
        >
          {rows.length ? "添加文件" : "选择文件"}
        </Button>
      </div>
      {rows.length > 0 && (
        <>
          <ImportFiles batch={batch} config={config.data} />
          <div className="import-actions">
            <div className="import-summary">
              <p role="status">{summary}</p>
              <SlowLoadingHint
                active={running}
                task={checking ? "check" : "import"}
              >
                文件处理仍在进行中，耗时取决于文件大小和轨迹点数。检查阶段可取消；导入结果未确认时请勿重复提交。
              </SlowLoadingHint>
            </div>
            {stopping && (
              <p className="overview-hint">
                正在取消检查，尚未确认的轨迹不会导入。
              </p>
            )}
            {uncertain > 0 ? (
              <Button disabled={running} onClick={() => void confirmImport()}>
                查询导入结果
              </Button>
            ) : (
              (unresolved || checking) && (
                <Button
                  variant={checking ? "outline" : "default"}
                  disabled={
                    checking
                      ? !showCancel || stopping
                      : running || !hasPlan || ready === 0
                  }
                  onClick={() => {
                    if (checking) {
                      cancelCheck();
                    } else {
                      void confirmImport();
                    }
                  }}
                >
                  {checking
                    ? stopping
                      ? "正在取消…"
                      : showCancel
                        ? "取消检查"
                        : "检查中…"
                    : applying
                      ? "正在导入…"
                      : "导入"}
                </Button>
              )
            )}
            {!running && imported.length > 0 && (
              <Button
                variant="default"
                onClick={() => {
                  const ids = imported.flatMap((row) =>
                    row.result?.entryId ? [row.result.entryId] : [],
                  );
                  if (workspace.showTracks) workspace.showTracks(ids);
                  else workspace.open("library", "imported");
                }}
              >
                查看已导入轨迹
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
