import type { CatalogSummary } from "../../shared/map.js";
import { Button } from "../components/controls/button.js";
import { Input } from "../components/ui/input.js";
import { Modal } from "../components/controls/modal.js";
import { Select } from "../components/controls/select.js";
import type { Overview } from "../map/map-types.js";
import type { LibraryFilters } from "./use-library-filters.js";
export function FilterDialog({
  filters,
  overview,
  catalog,
}: {
  filters: LibraryFilters;
  overview: Overview;
  catalog: CatalogSummary | undefined;
}) {
  const {
    setBrowseKind,

    dates,
    setDates,
    mapScope,
    setMapScope,
    importedScope,
    filterDraft,
    setFilterDraft,
    invalidDateRange,
  } = filters;
  function applyListFilters() {
    if (!filterDraft || invalidDateRange) return;
    if (mapScope) {
      if (!filterDraft.candidates.length) setMapScope(undefined);
      else
        setMapScope({
          ...mapScope,
          kind: filterDraft.kind,
          candidates: filterDraft.candidates,
          dates: { ...dates, from: filterDraft.from, to: filterDraft.to },
          offset: 0,
        });
    } else {
      setBrowseKind(filterDraft.kind);
      overview.setCandidates(filterDraft.candidates);
      setDates({ ...dates, from: filterDraft.from, to: filterDraft.to });
      overview.setOffset(0);
    }
    setFilterDraft(undefined);
  }

  return (
    <Modal
      title="筛选"
      open={!!filterDraft}
      onCancel={() => setFilterDraft(undefined)}
      footer={[
        <Button
          key="reset"
          onClick={() =>
            setFilterDraft({ kind: [], from: "", to: "", candidates: [] })
          }
        >
          重置
        </Button>,
        <Button key="cancel" onClick={() => setFilterDraft(undefined)}>
          取消
        </Button>,
        <Button
          key="apply"
          variant="default"
          disabled={invalidDateRange}
          onClick={applyListFilters}
        >
          应用
        </Button>,
      ]}
    >
      {filterDraft && (
        <div className="list-filter-fields">
          {filterDraft.candidates.length > 0 && (
            <div
              className="list-location-filter"
              role="group"
              aria-label={
                filterDraft.candidates === importedScope
                  ? "导入范围"
                  : "位置筛选"
              }
            >
              <span className="filter-category">
                {filterDraft.candidates === importedScope ? "导入" : "位置"}
              </span>
              <span className="filter-result">
                {filterDraft.candidates === importedScope
                  ? "本次导入"
                  : "点选附近"}
                ：{filterDraft.candidates.length}条
              </span>
              <Button
                size="sm"
                variant="outline"
                aria-label={
                  filterDraft.candidates === importedScope
                    ? "清除导入筛选"
                    : "清除位置筛选"
                }
                onClick={() =>
                  setFilterDraft({ ...filterDraft, candidates: [] })
                }
              >
                清除
              </Button>
            </div>
          )}
          <label htmlFor="filter-kind">轨迹分类</label>
          <Select
            id="filter-kind"
            aria-label="轨迹分类"
            multiple
            clearable
            placeholder="全部分类"
            value={filterDraft.kind}
            options={(catalog?.kinds ?? []).map((value) => ({
              value,
              label: value,
            }))}
            onChange={(kind) =>
              setFilterDraft({ ...filterDraft, kind: kind ?? [] })
            }
          />
          <div className="list-filter-dates">
            <div>
              <label htmlFor="filter-from">起始日期</label>
              <div className="filter-date-input" data-empty={!filterDraft.from}>
                <Input
                  id="filter-from"
                  type="date"
                  value={filterDraft.from}
                  onChange={(e) =>
                    setFilterDraft({ ...filterDraft, from: e.target.value })
                  }
                />
              </div>
            </div>
            <div>
              <label htmlFor="filter-to">截止日期</label>
              <div className="filter-date-input" data-empty={!filterDraft.to}>
                <Input
                  id="filter-to"
                  type="date"
                  value={filterDraft.to}
                  onChange={(e) =>
                    setFilterDraft({ ...filterDraft, to: e.target.value })
                  }
                />
              </div>
            </div>
          </div>
          {invalidDateRange && <p role="alert">截止日期不能早于起始日期。</p>}
        </div>
      )}
    </Modal>
  );
}
