import { formatInterval } from "./segments/breakpoints.js";
import { GAP_DETECTION_THRESHOLDS } from "../../shared/track-edit.js";
import { Button } from "../components/controls/button.js";
import {
  Select as BaseSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import { formatDistance } from "./edit-distance.js";
import type { EditDraft } from "./use-edit-draft.js";
import type { EditSession } from "./use-edit-session.js";
import type { EditActions } from "./edit-actions.js";
import type { EditInteraction } from "./use-edit-interaction.js";
import type { EditOverlay } from "./edit-overlay.js";

const gapSearchLabels = { standard: "标准", sensitive: "灵敏" };
function BreakpointSearch({
  sensitive,
  onSensitivityChange,
  onSearch,
  disabled,
}: {
  sensitive: boolean;
  onSensitivityChange: (sensitive: boolean) => void;
  onSearch: () => void;
  disabled: boolean;
}) {
  const mode = sensitive ? "sensitive" : "standard";
  return (
    <div className="inline-flex shrink-0 items-stretch">
      <Button
        className="relative rounded-r-none px-3 focus-visible:z-10"
        disabled={disabled}
        onClick={onSearch}
      >
        查找断点
      </Button>
      <BaseSelect
        value={mode}
        onValueChange={(value) => onSensitivityChange(value === "sensitive")}
        disabled={disabled}
      >
        <SelectTrigger
          aria-label="查找灵敏度"
          className="relative gap-1 rounded-l-none border-l-0 bg-background px-2 text-muted-foreground hover:bg-accent focus-visible:z-10 data-[size=default]:h-auto"
        >
          <SelectValue>{gapSearchLabels[mode]}</SelectValue>
        </SelectTrigger>
        <SelectContent position="popper" align="end" side="top" sideOffset={4}>
          {(["standard", "sensitive"] as const).map((value) => {
            const { gapSeconds, gapMeters } = GAP_DETECTION_THRESHOLDS[value];
            return (
              <SelectItem key={value} value={value} className="py-2">
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium">{gapSearchLabels[value]}</span>
                  <span className="text-xs whitespace-nowrap text-muted-foreground">
                    时间 ≥ {formatInterval(gapSeconds)} · 直线距离 ≥{" "}
                    {formatDistance(gapMeters)}
                  </span>
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </BaseSelect>
    </div>
  );
}
export function EditFooter({
  draft,
  session,
  actions,
  interaction,
  overlay,
}: {
  draft: EditDraft;
  session: EditSession;
  actions: EditActions;
  interaction: EditInteraction;
  overlay: EditOverlay;
}) {
  const {
    mode,
    setMode,
    drawing,
    setDrawing,
    setSnapStart,
    setSnapEnd,
    sensitiveGaps,
    setSensitiveGaps,
    drawMethod,
    pendingDrawings,
    setPendingDrawings,
    review,
  } = draft;
  const { busy, active, run, preview } = session;
  const {
    canSave,
    currentDirty,
    checkingImport,
    resetDraft,
    currentDrawing,
    prepare,
  } = actions;
  const { detect } = interaction;
  const { visualDrawing } = overlay;

  return (
    <div className="flex flex-wrap items-center justify-end gap-2 border-t bg-background py-3">
      {mode === "draw" && drawMethod === "map" && (
        <Button
          disabled={!drawing.length || busy || active || !!preview}
          onClick={() => {
            setDrawing(drawing.slice(0, -1));
            setSnapEnd(undefined);
            if (drawing.length <= 1) setSnapStart(undefined);
          }}
        >
          撤回
        </Button>
      )}
      {mode === "split_segment" && (
        <BreakpointSearch
          sensitive={sensitiveGaps}
          onSensitivityChange={setSensitiveGaps}
          disabled={busy || active || !!preview}
          onSearch={() => void run(detect)}
        />
      )}
      {mode === "prune" && (
        <Button
          disabled={busy || active || !!preview || !!review}
          onClick={() => void run(detect)}
        >
          查找漂移点
        </Button>
      )}
      {mode !== "fill_altitude" && (
        <Button disabled={busy || active || !currentDirty} onClick={resetDraft}>
          取消
        </Button>
      )}
      {mode === "draw" && (
        <Button
          disabled={!canSave || busy || active}
          title="暂存本段，返回分段管理继续补绘"
          onClick={() => {
            setPendingDrawings([
              ...pendingDrawings,
              {
                line: currentDrawing(),
                coordinates: visualDrawing,
              },
            ]);
            resetDraft();
            setMode("");
          }}
        >
          暂存
        </Button>
      )}
      <Button
        variant={mode === "prune" ? "destructive" : "default"}
        loading={(busy || active) && !checkingImport}
        disabled={!canSave || busy || active || !!preview}
        onClick={() => void run(prepare)}
      >
        {mode === "fill_altitude"
          ? "查询"
          : mode === "split_journey"
            ? "确认"
            : mode === "prune"
              ? "删除"
              : mode === "draw" && pendingDrawings.length
                ? "保存全部"
                : "保存"}
      </Button>
    </div>
  );
}
