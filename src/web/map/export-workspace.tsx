import { preferences } from "../cache/cache-options.js";
import { PrepareExport } from "../export/prepare-export.js";
import { Suspense } from "react";
import type { SelectedTrack } from "../../shared/map.js";
import { Button } from "../components/controls/button.js";
import { Select } from "../components/controls/select.js";
import { PanelHeader } from "../components/panel-header.js";
import { PanelLoading } from "../components/panel-loading.js";
import { PrintPanel } from "../print/print-panel.js";
import type { Dispatch, SetStateAction } from "react";
import type { Overview, PrintSession } from "./map-types.js";
import type { LibraryFilters } from "../library/use-library-filters.js";
import type { PanelNavigation } from "./use-panel-navigation.js";
import type { MapArchive } from "./use-map-archive.js";
import type { LibrarySelection } from "../library/use-library-selection.js";
import { ArchiveAction } from "./archive-action.js";
export function ExportWorkspace({
  nav,
  filters,
  selection,
  archive,
  overview,
  print,
  overviewError,
  setExportPreview,
}: {
  nav: PanelNavigation;
  filters: LibraryFilters;
  selection: LibrarySelection;
  archive: MapArchive;
  overview: Overview;
  print: PrintSession;
  overviewError: string;
  setExportPreview: Dispatch<SetStateAction<SelectedTrack[] | undefined>>;
}) {
  const {
    setParams,
    navigationState,
    setArchiveAction,
    setDetailOpen,
    setLibraryList,
    setDetailAction,
    exportEntries,
    exportSelection,
    exportKind,
    printMode,
    openPanel,
  } = nav;
  const { setMapScope } = filters;
  const { setBatch, setBatchMode, clearBatch } = selection;
  const { initialArchive, catalog, catalogError, busy } = archive;
  function returnFromExport(cancelSelection = false) {
    if (cancelSelection) clearBatch(true);
    else if (exportSelection) {
      setBatch(exportSelection);
      setBatchMode(true);
    }
    setLibraryList(true);
    setDetailOpen(false);
    setArchiveAction(undefined);
    openPanel("library");
  }

  return (
    <section aria-label="轨迹导出类型" className="export-panel">
      <PanelHeader
        title="导出轨迹"
        backLabel={exportEntries ? "返回轨迹列表" : undefined}
        onBack={exportEntries ? () => returnFromExport() : undefined}
      />
      <div className="export-scope">
        <span className="settings-field-label">导出范围</span>
        <p>
          {exportEntries
            ? `已选择 ${exportEntries.length} 条轨迹用于导出。`
            : "轨迹库中的全部轨迹"}
        </p>
        {exportEntries && (
          <Button
            variant="link"
            className="export-cancel-selection"
            onClick={() => returnFromExport(true)}
          >
            取消选择并返回列表
          </Button>
        )}
      </div>
      <div className="export-field">
        <label className="settings-field-label" htmlFor="track-export-kind">
          导出类型
        </label>
        <Select
          id="track-export-kind"
          aria-label="导出类型"
          placeholder="请选择导出类型"
          disabled={busy}
          value={exportKind}
          options={[
            { value: "zip", label: "压缩包" },
            { value: "kml", label: "聚合KML" },
            { value: "png", label: "PNG图像" },
          ]}
          onChange={(format: string) =>
            setParams(
              { panel: "export", format },
              { replace: true, state: navigationState },
            )
          }
        />
      </div>
      {!exportKind && !preferences.tracks && (
        <PrepareExport entries={exportEntries} />
      )}
      {(exportKind === "zip" || exportKind === "kml") && (
        <Suspense fallback={<PanelLoading />}>
          <ArchiveAction
            key={`${exportKind}:${JSON.stringify(exportEntries)}`}
            entries={exportEntries}
            overview={
              catalog?.archiveId === overview.query.data?.archiveId &&
              (catalog?.revision ?? 0) <= (overview.query.data?.revision ?? -1)
                ? overview.query.data
                : undefined
            }
            onPreview={setExportPreview}
            fixedOperation={
              exportKind === "zip" ? "archive:backup" : "archive:rebuild"
            }
          />
        </Suspense>
      )}
      {printMode && (
        <PrintPanel
          session={print}
          unavailable={
            catalogError ||
            overviewError ||
            (!initialArchive ? "后台尚未配置轨迹库" : "")
          }
          onAdjustSelection={() => {
            print.clearError();
            setDetailAction(undefined);
            setDetailOpen(false);
            setArchiveAction(undefined);
            setLibraryList(true);
            setMapScope(undefined);
            if (exportSelection) setBatch(exportSelection);
            setBatchMode(true);
            setParams(
              { panel: "library", return: "print" },
              { state: navigationState },
            );
          }}
        />
      )}
    </section>
  );
}
