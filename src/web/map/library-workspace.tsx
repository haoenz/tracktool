import { Button } from "../components/controls/button.js";
import { PanelHeader } from "../components/panel-header.js";
import { LoadingPlaceholder } from "../components/loading-feedback.js";
import { LibraryList } from "../library/library-list.js";
import type { Overview } from "./map-types.js";

import type { LibraryFilters } from "../library/use-library-filters.js";
import type { PanelNavigation } from "./use-panel-navigation.js";
import type { MapArchive } from "./use-map-archive.js";
import type { LibrarySelection } from "../library/use-library-selection.js";
export function LibraryWorkspace({
  nav,
  filters,
  selection,
  archive,
  overview,
  listScrollKey,
  listLoading,
}: {
  nav: PanelNavigation;
  filters: LibraryFilters;
  selection: LibrarySelection;
  archive: MapArchive;
  overview: Overview;
  listScrollKey: string;
  listLoading: boolean;
}) {
  const {
    panel,
    setParams,
    navigationState,
    archiveAction,
    setArchiveAction,
    detailOpen,
    setDetailOpen,
    setEditing,

    adjustingPrintSelection,
  } = nav;
  const {
    filter,
    setFilter,
    kind,
    dates,
    setDates,
    mapScope,
    setMapScope,
    setFilterDraft,
  } = filters;
  const {
    browseVisibility,
    toggleBrowse,
    visible,
    visibilityRows,
    visibilityPending,
    visibilityBusy,
    toggleListVisibility,
    batch,
    setBatch,
    batchMode,
    setBatchMode,
    batchSelecting,
    batchEntries,
    batchPending,
    clearBatch,
    toggleBatchEntry,
    selectAllMatching,
  } = selection;
  const { initialArchive, catalog, catalogError, busy, openArchive } = archive;
  const filtersApplied = !!(
    kind.length > 0 ||
    dates.from ||
    dates.to ||
    overview.candidates.length
  );

  return (
    <section
      className="track-list-section"
      hidden={
        panel !== "library" || (!!overview.id && detailOpen) || !!archiveAction
      }
    >
      <div className="track-list-content">
        {!mapScope && (
          <PanelHeader
            title="轨迹列表"
            className={
              adjustingPrintSelection ? undefined : "mobile-panel-header"
            }
            backLabel="返回出图"
            onBack={
              adjustingPrintSelection
                ? () =>
                    setParams(
                      { panel: "export", format: "png" },
                      { state: navigationState },
                    )
                : undefined
            }
          />
        )}
        {mapScope && (
          <PanelHeader
            title="此处的轨迹"
            backLabel="返回筛选结果"
            onBack={() => setMapScope(undefined)}
          />
        )}
        {overview.query.data?.summary?.entries === 0 && (
          <p>
            轨迹库为空，可以导入 KML 开始浏览。
            <Button onClick={() => setArchiveAction("archive:push")}>
              导入 KML
            </Button>
          </p>
        )}
        {!!overview.query.data?.summary?.invalid && (
          <p className="overview-hint">
            {overview.query.data.summary.invalid}{" "}
            条轨迹存在异常，可在列表查看原因。
          </p>
        )}
        {!catalog &&
          (!initialArchive ? (
            <div className="track-list-status" role="status">
              后台尚未配置轨迹库
            </div>
          ) : catalogError ? (
            <div className="track-list-status" role="alert">
              轨迹库读取失败：{catalogError}
              <Button size="sm" onClick={() => void openArchive()}>
                重试读取轨迹库
              </Button>
            </div>
          ) : (
            <LoadingPlaceholder label="正在读取轨迹库…" />
          ))}
        {catalog && (
          <LibraryList
            scrollKey={listScrollKey}
            toolbar={{
              batchMode,
              batchBusy: batchSelecting || batchPending,
              batchDisabled:
                batchSelecting ||
                batchPending ||
                !overview.list.data?.total ||
                !batchEntries,
              onSelectAll: (checked) => void selectAllMatching(checked),
              visibilityBusy: visibilityBusy || visibilityPending,
              visibilityDisabled:
                visibilityBusy ||
                visibilityPending ||
                !overview.list.data?.total,
              onToggleVisibility: () => void toggleListVisibility(),
              filtersApplied,
              onOpenFilters: () =>
                setFilterDraft({
                  kind,
                  from: dates.from,
                  to: dates.to,
                  candidates: overview.candidates,
                }),
              filter,
              onFilter: setFilter,
              sort: dates.sort,
              onSort: (sort: string) => setDates({ ...dates, sort }),
              onToggleBatch: () => {
                if (batchMode) clearBatch(true);
                else setBatchMode(true);
              },
            }}
            entries={visible}
            matchingEntries={visibilityRows.data}
            visibilityPending={visibilityPending}
            visibilityError={visibilityRows.isError}
            selectedId={overview.id}
            visibility={browseVisibility}
            batch={batch}
            batchSelecting={batchSelecting}
            loading={listLoading}
            fetching={overview.list.isFetching}
            error={overview.list.error?.message}
            onRetry={() => void overview.list.refetch()}
            total={overview.list.data?.total}
            offset={overview.offset}
            onOffset={(offset) => {
              if (mapScope) setMapScope({ ...mapScope, offset });
              else overview.setOffset(offset);
            }}
            onOpen={(entry) => {
              overview.setId(entry.id);
              setDetailOpen(true);
              setEditing(false);
            }}
            onToggleBatch={toggleBatchEntry}
            onToggleVisible={(entry, checked) =>
              toggleBrowse(entry.id, entry.entry, checked)
            }
            onSelectPage={(checked) =>
              setBatch((old) => {
                const next = { ...old };
                for (const entry of visible) {
                  if (checked) next[entry.id] = entry.entry;
                  else delete next[entry.id];
                }
                return next;
              })
            }
            exportDisabled={busy || batchSelecting}
            onExport={() => {
              setParams(
                adjustingPrintSelection
                  ? { panel: "export", format: "png" }
                  : { panel: "export" },
                { state: { exportSelection: batch } },
              );
            }}
          />
        )}
      </div>
    </section>
  );
}
