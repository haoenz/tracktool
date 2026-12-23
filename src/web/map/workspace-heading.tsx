import { operationLabel } from "../../shared/work.js";
import { PanelHeader } from "../components/panel-header.js";
import type { Overview } from "./map-types.js";
import type { PanelNavigation } from "./use-panel-navigation.js";
import { panels } from "./use-panel-navigation.js";
export function WorkspaceHeading({
  nav,
  overview,
  listVisible,
}: {
  nav: PanelNavigation;
  overview: Overview;
  listVisible: boolean;
}) {
  const {
    panel,
    navigate,
    archiveAction,
    setArchiveAction,
    uploadDetail,
    detailOpen,
    setDetailOpen,
    editing,
    editorHeader,
    finishEditing,
    libraryList,
    setLibraryList,
    editorTitles,
    editorView,
    setDetailAction,
  } = nav;

  return (
    <>
      {" "}
      {!listVisible &&
        panel !== "export" &&
        panel !== "settings" &&
        archiveAction !== "archive:push" && (
          <PanelHeader
            title={
              panel === "library" && archiveAction
                ? operationLabel(archiveAction)
                : panel === "library" && overview.id && detailOpen
                  ? editing
                    ? (editorHeader?.title ?? editorTitles[editorView])
                    : (overview.selected?.name ?? "轨迹详情")
                  : panel === "library" && libraryList
                    ? "轨迹列表"
                    : panel
                      ? panels[panel]
                      : ""
            }
            headingClassName={
              panel === "library" && overview.id && detailOpen
                ? "track-detail-heading"
                : undefined
            }
            backLabel={
              panel === "library" && archiveAction
                ? "返回轨迹库"
                : panel === "library" && overview.id && detailOpen
                  ? editing
                    ? (editorHeader?.backLabel ?? "返回详情")
                    : uploadDetail
                      ? "返回上传列表"
                      : "返回列表"
                  : "返回轨迹库"
            }
            onBack={
              panel === "library" && archiveAction
                ? () => setArchiveAction(undefined)
                : panel === "library" && overview.id && detailOpen
                  ? () => {
                      if (editing) {
                        if (editorHeader) {
                          editorHeader.onBack();
                          return;
                        }
                        finishEditing();
                        return;
                      }
                      if (uploadDetail) {
                        void navigate(-1);
                        return;
                      }
                      setDetailOpen(false);
                      setLibraryList(true);
                      setDetailAction(undefined);
                    }
                  : panel === "library" && libraryList
                    ? () => setLibraryList(false)
                    : undefined
            }
          />
        )}
    </>
  );
}
