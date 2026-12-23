import { useMemo, useState } from "react";
import type { OverviewListScope } from "../overview/overview.js";
import { useSessionState } from "../app/session-state.js";

export function useLibraryFilters(archive: string) {
  const [browseFilter, setBrowseFilter] = useSessionState(
    `tracktool:${archive}:search`,
    "",
  );
  const [savedBrowseKind, setBrowseKind] = useSessionState<string | string[]>(
    `tracktool:${archive}:kind`,
    [],
  );
  const [browseDates, setBrowseDates] = useSessionState(
    `tracktool:${archive}:dates`,
    {
      from: "",
      to: "",
      sort: "date-desc",
    },
  );
  const [mapScope, setMapScope] = useState<OverviewListScope>();
  const filter = mapScope?.search ?? browseFilter;
  const setFilter = (search: string) => {
    if (mapScope) setMapScope({ ...mapScope, search, offset: 0 });
    else setBrowseFilter(search);
  };
  const browseKind = useMemo(
    () =>
      Array.isArray(savedBrowseKind)
        ? savedBrowseKind
        : savedBrowseKind === "all"
          ? []
          : [savedBrowseKind],
    [savedBrowseKind],
  );
  const kind = mapScope?.kind ?? browseKind;
  const dates =
    mapScope?.dates ??
    (browseDates.sort === "name"
      ? { ...browseDates, sort: "date-desc" as const }
      : browseDates);
  const setDates = (dates: OverviewListScope["dates"]) => {
    if (mapScope) setMapScope({ ...mapScope, dates, offset: 0 });
    else setBrowseDates(dates);
  };
  const [importedScope, setImportedScope] = useState<string[]>();
  const [filterDraft, setFilterDraft] = useState<{
    kind: string[];
    from: string;
    to: string;
    candidates: string[];
  }>();
  const invalidDateRange = !!(
    filterDraft?.from &&
    filterDraft.to &&
    filterDraft.from > filterDraft.to
  );
  function resetFilters() {
    setMapScope(undefined);
    setBrowseFilter("");
    setBrowseKind([]);
    setBrowseDates({ from: "", to: "", sort: "date-desc" });
  }

  return {
    browseFilter,
    browseKind,
    browseDates,
    filter,
    setFilter,
    setBrowseKind,
    kind,
    dates,
    setDates,
    mapScope,
    setMapScope,
    importedScope,
    setImportedScope,
    filterDraft,
    setFilterDraft,
    invalidDateRange,
    resetFilters,
  };
}
export type LibraryFilters = ReturnType<typeof useLibraryFilters>;
