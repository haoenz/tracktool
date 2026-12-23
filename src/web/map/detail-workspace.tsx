import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { toast } from "sonner";
import type { SelectedTrack } from "../../shared/map.js";
import type { HistoryEvent } from "../../shared/track-edit.js";
import { api, request } from "../api/api.js";
import { PanelLoading } from "../components/panel-loading.js";
import { DeleteTrackDialog } from "../detail/delete-track-dialog.js";
import { DetailPanel } from "../detail/detail-panel.js";
import { downloadBlob } from "../lib/download.js";
import { TrackDetailLinks } from "../detail/track-detail-links.js";
import { TrackDetailToolbar } from "../detail/track-detail-toolbar.js";
import type { AnalysisOverlay } from "../analysis/analysis-overlay.js";
import type { Dispatch, SetStateAction } from "react";
import type { AnalysisSample } from "../../shared/track-analysis.js";
import type { Overview } from "./map-types.js";

import type { PanelNavigation } from "./use-panel-navigation.js";
import type { LibrarySelection } from "../library/use-library-selection.js";
const TrackEditor = lazy(() => import("../editor/track-editor.js"));
export function DetailWorkspace({
  nav,
  selection,
  overview,
  initialArchive,
  setAnalysisOverlay,
  handleSample,
  fitTracks,
}: {
  nav: PanelNavigation;
  selection: LibrarySelection;
  overview: Overview;
  initialArchive: string;
  setAnalysisOverlay: Dispatch<SetStateAction<AnalysisOverlay | undefined>>;
  handleSample: (sample?: AnalysisSample) => void;
  fitTracks: (tracks: SelectedTrack[]) => void;
}) {
  const {
    panel,
    archiveAction,
    setArchiveAction,
    uploadDetail,
    detailOpen,
    setDetailOpen,
    editing,
    setEditing,
    setEditorHeader,
    editMap,
    setLibraryList,
    editorTitles,
    editorView,
    setEditorView,
    detailAction,
    setDetailAction,
  } = nav;
  const { selectedVisible, toggleBrowse } = selection;
  const [downloadingTrack, setDownloadingTrack] = useState(false);
  const detailHistory = useQuery({
    queryKey: ["track-history", overview.id, "timeline", 0],
    queryFn: () =>
      api<{ events: HistoryEvent[]; next_cursor: number | null }>(
        `/api/tracks/${overview.id}/history?cursor=0`,
      ),
    enabled:
      !!overview.id &&
      panel === "library" &&
      detailOpen &&
      !editing &&
      !archiveAction,
  });
  const detailLinks = (["display", "history"] as const).filter((view) =>
    view === "display"
      ? overview.selected?.segments !== 1
      : !!detailHistory.data &&
        (detailHistory.data.next_cursor !== null ||
          detailHistory.data.events.length > 1 ||
          detailHistory.data.events.some(
            (event) => !["import", "push"].includes(event.kind),
          )),
  );

  return (
    <DetailPanel
      hidden={panel !== "library" || !detailOpen || !!archiveAction}
      editing={editing}
      entry={overview.selected}
      scope={initialArchive}
      insightsActive={
        panel === "library" && detailOpen && !editing && !archiveAction
      }
      onOverlay={setAnalysisOverlay}
      onSample={handleSample}
      error={overview.detailError}
      onRetry={overview.retryDetail}
      editor={
        <Suspense fallback={<PanelLoading />}>
          {editing && (
            <TrackEditor
              key={overview.id + ":" + editorView}
              view={editorView}
              onHeaderChange={setEditorHeader}
              initialEntry={overview.id}
              onEntryChange={(id) => {
                overview.setId(id);
                setEditing(false);
              }}
              active={
                editing && detailOpen && panel === "library" && !archiveAction
              }
            />
          )}
        </Suspense>
      }
      dialog={
        detailAction ? (
          <DeleteTrackDialog
            key={detailAction.entry}
            entry={detailAction.entry}
            onClose={() => setDetailAction(undefined)}
            onDeleted={() => {
              // A completed upload row would still link to the deleted entry.
              if (uploadDetail) setArchiveAction(undefined);
              setDetailAction(undefined);
              setDetailOpen(false);
              setEditing(false);
              overview.setId("");
              setLibraryList(true);
            }}
          />
        ) : undefined
      }
    >
      <TrackDetailToolbar
        onLocate={() =>
          fitTracks(editMap ? editMap.tracks : [overview.selectedTrack!])
        }
        locateDisabled={
          editMap
            ? !editMap.tracks.some((track) => track.points > 0)
            : !overview.selectedTrack
        }
        visible={selectedVisible}
        visibilityDisabled={!overview.selected}
        onToggleVisible={() =>
          toggleBrowse(
            overview.selected!.id,
            overview.selected!.entry,
            !selectedVisible,
          )
        }
        onEdit={() => {
          setEditorView("edit");
          setEditing(true);
          setDetailAction(undefined);
        }}
        downloading={downloadingTrack}
        downloadDisabled={
          !overview.selectedDetail ||
          overview.selectedDetail.entry.id !== overview.id ||
          overview.selectedDetail.entry.sha256 !== overview.selected?.sha256
        }
        onDownload={() => {
          const entry = overview.selectedDetail!.entry;
          setDownloadingTrack(true);
          void request(
            "/api/tracks/" +
              encodeURIComponent(entry.id) +
              "/download?sha256=" +
              entry.sha256,
          )
            .then(async (response) =>
              downloadBlob(
                await response.blob(),
                entry.entry.split("/").at(-1) ?? "track.kml",
              ),
            )
            .catch((error) =>
              toast.error(
                error instanceof Error ? error.message : "下载失败，请重试",
              ),
            )
            .finally(() => setDownloadingTrack(false));
        }}
        deleteDisabled={!overview.selected}
        onDelete={() =>
          setDetailAction({
            operation: "archive:delete",
            entry: overview.selected!.entry,
          })
        }
      />
      <TrackDetailLinks
        views={detailLinks}
        titles={editorTitles}
        onSelect={(view) => {
          setEditorView(view);
          setEditing(true);
          setDetailAction(undefined);
        }}
      />
    </DetailPanel>
  );
}
