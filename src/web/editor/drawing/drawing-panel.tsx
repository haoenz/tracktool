import { useEditorRead } from "../use-editor-read.js";
import {
  Check,
  CircleAlert,
  Link,
  LoaderCircle,
  Upload,
  X,
} from "lucide-react";
import { api } from "../../api/api.js";
import { Button } from "../../components/controls/button.js";
import { Select } from "../../components/controls/select.js";
import { Badge } from "../../components/ui/badge.js";
import { importError } from "../../import/import-error.js";
import { editTracks } from "../track-editor-map.js";
import { useWorkspace } from "../../app/workspace.js";
import { drawBeforeColor, drawAfterColor } from "./colors.js";
import type { EditDraft } from "../use-edit-draft.js";
import type { EditSession } from "../use-edit-session.js";
import type { EditActions } from "../edit-actions.js";
const fileSize = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.ceil(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
export function DrawingPanel({
  draft,
  session,
  actions,
}: {
  draft: EditDraft;
  session: EditSession;
  actions: EditActions;
}) {
  const {
    drawing,
    setDrawing,
    snapStart,
    setSnapStart,
    snapEnd,
    setSnapEnd,
    drawMethod,
    setDrawMethod,
    pendingDrawings,
    importKml,
    setImportKml,
    importFile,
    setImportFile,
    importFailure,
    setImportFailure,
    importDragging,
    setImportDragging,
    importInput,
    importDragDepth,
  } = draft;
  const { setError, busy, d, active, run, preview } = session;
  const { checkingImport, importLocked, resetDraft } = actions;
  const workspace = useWorkspace();
  const importFailureInfo = importError(importFailure);
  function clearImport() {
    setImportKml("");
    setImportFile(undefined);
    setImportFailure("");
    setDrawing([]);
    setImportDragging(false);
    setError("");
  }
  const readLine = useEditorRead(
    JSON.stringify([
      session.visible,
      session.entryId,
      d?.entry.generation,
      draft.drawMethod,
    ]),
  );
  function acceptImport(file: File) {
    if (busy || active || preview) return;
    setDrawing([]);
    setImportKml("");
    setImportFailure("");
    setImportFile({ name: file.name, size: file.size });
    void run(async () => {
      if (!/\.kml$/i.test(file.name)) throw new Error("请选择 KML 文件。");
      if (file.size > 8 * 1024 * 1024)
        throw new Error("KML 文件不能超过 8 MiB");
      const imported = await readLine(async (signal) => {
        const kml = await file.text();
        signal.throwIfAborted();
        const result = await api<{ coordinates: [number, number][] }>(
          "/api/tracks/import-line",
          { kml },
          signal,
        );
        return { kml, result };
      });
      if (!imported) return;
      const { kml, result } = imported;
      setImportKml(kml);
      setDrawing(result.coordinates.map(([x, y]) => [x, y]));
      workspace.fit(
        editTracks({
          segments: [
            {
              segment_id: "new-drawing",
              coordinates: result.coordinates,
            },
          ],
          connections: [],
        }),
      );
    }, setImportFailure);
  }
  function snapBadge(
    endpoint: "起点" | "终点",
    id: string | undefined,
    onClear: () => void,
  ) {
    if (!id) return null;
    const segment = d?.segments.find((s) => s.segment_id === id);
    const label = `取消${endpoint}吸附`;
    return (
      <Badge
        variant="secondary"
        className="gap-1.5 overflow-visible border-0 py-0 pr-0 pl-3"
      >
        <Link aria-hidden="true" className="text-muted-foreground" />
        <span>
          {endpoint} · 片段{segment && ` ${segment.ordinal + 1} `}
          {endpoint === "起点" ? "末尾" : "开头"}
        </span>
        <button
          type="button"
          title={label}
          aria-label={label}
          className="grid size-7 place-items-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground max-md:size-11 pointer-coarse:size-11"
          onClick={onClear}
        >
          <X aria-hidden="true" className="size-3.5" />
        </button>
      </Badge>
    );
  }

  return (
    <>
      {!!pendingDrawings.length && (
        <p className="text-xs text-muted-foreground">
          已暂存 {pendingDrawings.length} 段补绘，将与本段一起保存。
        </p>
      )}
      <Select
        aria-label="补绘方式"
        value={drawMethod}
        options={[
          { value: "map", label: "地图绘制" },
          { value: "import", label: "上传轨迹" },
        ]}
        onChange={(value) => {
          resetDraft();
          setDrawMethod(value);
        }}
      />
      {drawMethod === "import" ? (
        <>
          <input
            ref={importInput}
            className="sr-only"
            tabIndex={-1}
            type="file"
            accept=".kml,application/vnd.google-earth.kml+xml"
            aria-label="导入 KML 轨迹"
            disabled={importLocked}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) acceptImport(file);
            }}
          />
          <div
            className={`import-dropzone compact${importDragging ? " dragging" : ""}`}
            aria-disabled={importLocked}
            onDragEnter={(event) => {
              event.preventDefault();
              if (!importLocked && event.dataTransfer.types.includes("Files")) {
                importDragDepth.current++;
                setImportDragging(true);
              }
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = importLocked ? "none" : "copy";
            }}
            onDragLeave={(event) => {
              event.preventDefault();
              if (--importDragDepth.current <= 0) {
                importDragDepth.current = 0;
                setImportDragging(false);
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              importDragDepth.current = 0;
              setImportDragging(false);
              const files = event.dataTransfer.files;
              if (importLocked) return;
              if (files.length > 1) {
                setError("补绘一次只能导入一个 KML 文件。");
                return;
              }
              const file = files[0];
              if (file) acceptImport(file);
            }}
          >
            <Upload className="import-upload-icon" aria-hidden="true" />
            <div>
              {importFile && <strong>更换补绘文件</strong>}
              <span>支持格式：.kml</span>
            </div>
            <Button
              variant={importFile ? "outline" : "default"}
              disabled={importLocked}
              onClick={() => importInput.current?.click()}
            >
              {importFile ? "更换文件" : "选择文件"}
            </Button>
          </div>
          {importFile && (
            <section aria-label="已选 KML 文件" className="import-files">
              <article
                className="import-file"
                aria-label={importFile.name}
                data-stage={importKml ? "done" : busy ? "reading" : "error"}
              >
                <div className="import-file-main">
                  <span className="import-state-icon" aria-hidden="true">
                    {checkingImport ? (
                      <LoaderCircle className="animate-spin" />
                    ) : importKml ? (
                      <Check />
                    ) : (
                      <CircleAlert />
                    )}
                  </span>
                  <div className="import-file-info">
                    <strong title={importFile.name}>{importFile.name}</strong>
                    <div className="import-file-meta">
                      <span>{fileSize(importFile.size)}</span>
                      <span>
                        {checkingImport
                          ? "正在检查轨迹"
                          : importKml
                            ? `检查通过 · ${drawing.length} 点`
                            : importFailureInfo.label}
                      </span>
                    </div>
                  </div>
                  <div className="import-row-actions">
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={importLocked}
                      title="移除文件"
                      aria-label={`移除 ${importFile.name}`}
                      onClick={clearImport}
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                {!busy && !importKml && importFailureInfo.detail && (
                  <p className="import-file-error">
                    {importFailureInfo.detail}
                  </p>
                )}
              </article>
            </section>
          )}
        </>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            点击地图绘制至少两个点，靠近端点自动吸附。
          </p>
          <p className="text-xs text-muted-foreground">
            <span style={{ color: drawBeforeColor }}>青色</span>
            为插入点之前的轨迹，
            <span style={{ color: drawAfterColor }}>紫色</span>
            为之后的轨迹。
          </p>
          <div className="flex flex-col items-start gap-1.5" aria-live="polite">
            <span className="text-sm tabular-nums">
              已画 {drawing.length} 点
            </span>
            {snapBadge("起点", snapStart, () => setSnapStart(undefined))}
            {snapBadge("终点", snapEnd, () => setSnapEnd(undefined))}
          </div>
        </>
      )}
    </>
  );
}
