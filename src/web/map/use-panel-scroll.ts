import { useLayoutEffect, useRef } from "react";
import type { Overview, PrintSession } from "./map-types.js";
import type { LibraryFilters } from "../library/use-library-filters.js";
import type { PanelNavigation } from "./use-panel-navigation.js";

export function usePanelScroll(
  nav: PanelNavigation,
  filters: LibraryFilters,
  overview: Overview,
  print: PrintSession,
) {
  const {
    panel,
    detailOpen,
    editing,
    archiveAction,
    mountedAction,
    uploadTrigger,
  } = nav;
  const { filter, kind, dates, mapScope } = filters;
  const controls = useRef<HTMLElement>(null);
  const scrollPositions = useRef(new Map<string, number>());
  const listVisible =
    panel === "library" && !(overview.id && detailOpen) && !archiveAction;
  const listScrollKey = JSON.stringify([
    mapScope ? "map" : "browse",
    filter,
    kind,
    dates,
    overview.candidates,
    overview.offset,
  ]);
  const scrollKey =
    panel === "export"
      ? print.inRange
        ? "export:range"
        : "export"
      : `${panel}:${panel === "library" && detailOpen && overview.id ? overview.id : listScrollKey}:${panel === "library" ? (archiveAction ?? "list") : ""}:${panel === "library" && editing}`;
  useLayoutEffect(() => {
    const el = controls.current;
    if (el && (!listVisible || !overview.list.isFetching))
      el.scrollTop = scrollPositions.current.get(scrollKey) ?? 0;
  }, [scrollKey, listVisible, overview.list.isFetching]);
  const previousDetail = useRef(false);
  useLayoutEffect(() => {
    if (!mountedAction) uploadTrigger.current = null;
    if (panel !== "library") return;
    if (detailOpen && !previousDetail.current)
      controls.current
        ?.querySelector<HTMLElement>(".track-detail-heading")
        ?.focus({ preventScroll: true });
    else if (
      !detailOpen &&
      previousDetail.current &&
      archiveAction === "archive:push"
    )
      uploadTrigger.current?.focus({ preventScroll: true });
    else if (!detailOpen && previousDetail.current)
      controls.current
        ?.querySelector<HTMLElement>('.track-row-name[aria-pressed="true"]')
        ?.focus({ preventScroll: true });
    previousDetail.current = detailOpen;
  }, [detailOpen, panel, archiveAction, mountedAction]);

  return { controls, scrollPositions, scrollKey, listScrollKey, listVisible };
}
export type PanelScroll = ReturnType<typeof usePanelScroll>;
