import { useEffect } from "react";
import { Alert } from "../components/controls/alert.js";
import { Button } from "../components/controls/button.js";
import { Select } from "../components/controls/select.js";
import { isRegisteredTag, TagPicker } from "../components/tag-picker.js";
import {
  LoadingFeedback,
  LoadingPlaceholder,
} from "../components/loading-feedback.js";
import { PanelLoading } from "../components/panel-loading.js";
import { journeyColors } from "./segments/split-journey-editor.js";
import { TrackEditorMap } from "./track-editor-map.js";
import { TrackHistory } from "../detail/track-history.js";
import "../work/work.css";
import { useWorkspace } from "../app/workspace.js";
import type { EditorProps } from "./editor-types.js";
import { useEditDraft } from "./use-edit-draft.js";
import { useEditSession } from "./use-edit-session.js";
import { createEditActions } from "./edit-actions.js";
import { useEditInteraction } from "./use-edit-interaction.js";
import { editOverlay } from "./edit-overlay.js";
import { AltitudeResult } from "./altitude/altitude-result.js";
import { JourneyPreview } from "./segments/journey-preview.js";
import { BreakpointList } from "./segments/breakpoint-list.js";
import { PrunePanel } from "./segments/prune-panel.js";
import { DrawingPanel } from "./drawing/drawing-panel.js";
import { AltitudeSummary } from "./altitude/altitude-summary.js";
import { JourneyPanel } from "./segments/journey-panel.js";
import { PresentationPanel } from "./segments/presentation-panel.js";
import { EditFooter } from "./edit-footer.js";
const editActions: Record<string, string> = {
  split_segment: "断开轨迹",
  prune: "删除轨迹点",
  draw: "补绘轨迹",
  fill_altitude: "填充高程",
  set_tag: "修改标签",
  split_journey: "拆分行程",
};
function TrackEditor({
  initialEntry,
  view = "edit",
  active: visible = true,
  onEntryChange,
  onHeaderChange,
}: EditorProps) {
  const workspace = useWorkspace();
  const draft = useEditDraft();
  const session = useEditSession(
    draft,
    initialEntry,
    view,
    visible,
    onEntryChange,
  );
  const actions = createEditActions(draft, session);
  const interaction = useEditInteraction(draft, session, view);
  const overlay = editOverlay(draft, session, view, workspace.showTunnels);
  const {
    mode,
    setMode,
    segmentId,

    drawing,
    setPendingDrawings,
    tag,
    setTag,
  } = draft;
  const {
    entryId,
    error,
    busy,
    directSave,
    config,
    target,
    tagData,
    geometry,
    task,
    resultGeometry,
    active,
    currentTag,
    preview,
    d,
    settings,
  } = session;
  const { assign, fillAltitudeFailure, currentDirty, draftDirty, resetDraft } =
    actions;
  const { locateTrack, chooseSegment, pick, segmentOptions } = interaction;
  const { displayed, drawSegmentColors } = overlay;
  useEffect(() => {
    if (!mode || view === "history") return;
    onHeaderChange?.({
      title: editActions[mode]!,
      backLabel: view === "display" ? "返回分段管理" : "返回编辑操作",
      onBack: () => {
        if (busy || active) return;
        if (currentDirty && !window.confirm("有未保存的修改，是否放弃并返回？"))
          return;
        resetDraft();
        setMode("");
      },
    });
    return () => onHeaderChange?.(undefined);
  }, [view, mode, busy, active, d, currentDirty, onHeaderChange]);
  const saving =
    (busy && (directSave || !!preview)) ||
    (active &&
      (task.isPending || task.data?.request.operation === "track:apply"));
  useEffect(() => {
    workspace.editorStatus(saving ? "saving" : draftDirty ? "dirty" : "clean");
    return () => workspace.editorStatus("clean");
  }, [workspace.editorStatus, draftDirty, saving]);
  return (
    <div className="track-editor">
      {[
        error,
        task.data?.error?.message,
        config.error?.message,
        tagData.error?.message,
        target.error?.message,
        geometry.error?.message,
        resultGeometry.error?.message,
      ]
        .filter(Boolean)
        .map((e, i) => (
          <Alert key={i} type="error" title={e} />
        ))}
      {(error || task.data?.error) &&
        !fillAltitudeFailure &&
        mode !== "prune" && (
          <Button
            disabled={busy || active}
            onClick={() => {
              if (
                draftDirty &&
                !window.confirm("重新载入会放弃当前修改，是否继续？")
              )
                return;
              resetDraft();
              setPendingDrawings([]);
              void target.refetch();
            }}
          >
            重新载入轨迹
          </Button>
        )}
      {!target.data && target.isPending && (
        <LoadingPlaceholder
          active={visible}
          variant="detail"
          label="正在读取编辑数据…"
        />
      )}
      <LoadingFeedback
        active={!!target.data && target.isFetching}
        label="正在更新编辑数据…"
      />
      {(target.error ||
        geometry.error ||
        resultGeometry.error ||
        config.error ||
        tagData.error) && (
        <Button
          onClick={() => {
            if (target.error) void target.refetch();
            if (geometry.error) void geometry.refetch();
            if (resultGeometry.error) void resultGeometry.refetch();
            if (config.error) void config.refetch();
            if (tagData.error) void tagData.refetch();
          }}
        >
          重试读取编辑数据
        </Button>
      )}
      {d && settings && (
        <>
          {d.entry.state !== "active" && (
            <Alert
              type="info"
              title="该行程已成为历史来源，可从历史中查看或撤销原操作组。"
            />
          )}
          {d.manifest_status !== "ready" && (
            <Alert
              type="warning"
              title="此版本暂不可编辑"
              description={d.manifest_error}
            />
          )}
          {view === "display" && !mode && (
            <PresentationPanel
              draft={draft}
              session={session}
              actions={actions}
              interaction={interaction}
              d={d}
              settings={settings}
            />
          )}
          {view === "edit" && !mode && (
            <div className="grid grid-cols-2 gap-2" aria-label="选择编辑操作">
              {Object.entries(editActions)
                .filter(([key]) => key !== "draw")
                .map(([key, label]) => (
                  <Button
                    key={key}
                    className="h-auto min-h-12 whitespace-normal"
                    onClick={() => {
                      resetDraft();
                      setMode(key);
                      locateTrack();
                    }}
                  >
                    {label}
                  </Button>
                ))}
            </div>
          )}
          {(view === "edit" || view === "display") && mode && (
            <section aria-label={editActions[mode]} className="space-y-3">
              {mode === "fill_altitude" && preview ? (
                <AltitudeResult
                  draft={draft}
                  session={session}
                  interaction={interaction}
                  preview={preview}
                />
              ) : (
                <>
                  <fieldset
                    disabled={busy || active || !!preview}
                    className="min-w-0 space-y-3"
                  >
                    {mode === "split_segment" && segmentOptions.length > 1 && (
                      <Select
                        aria-label="选择编辑片段"
                        value={segmentId}
                        options={segmentOptions}
                        onChange={chooseSegment}
                        disabled={busy || active || !!preview}
                      />
                    )}
                    {mode === "prune" && segmentOptions.length > 1 && (
                      <div className="space-y-2" aria-label="选择编辑片段">
                        {segmentOptions.map((option) => (
                          <Button
                            key={option.value}
                            className="h-auto w-full justify-start whitespace-normal"
                            aria-pressed={segmentId === option.value}
                            variant={
                              segmentId === option.value ? "default" : "outline"
                            }
                            onClick={() => chooseSegment(option.value)}
                          >
                            {option.label}
                          </Button>
                        ))}
                      </div>
                    )}
                    {mode === "split_segment" && (
                      <BreakpointList
                        draft={draft}
                        overlay={overlay}
                        session={session}
                        interaction={interaction}
                      />
                    )}
                    {mode === "prune" && (
                      <PrunePanel
                        draft={draft}
                        interaction={interaction}
                        overlay={overlay}
                      />
                    )}
                    {mode === "draw" && (
                      <DrawingPanel
                        draft={draft}
                        session={session}
                        actions={actions}
                      />
                    )}
                    {mode === "fill_altitude" && (
                      <AltitudeSummary session={session} actions={actions} />
                    )}
                    {mode === "set_tag" &&
                      (tagData.data && config.data ? (
                        <TagPicker
                          config={config.data.config}
                          value={tag ?? currentTag}
                          onChange={setTag}
                          legend={
                            !currentTag ||
                            !isRegisteredTag(config.data.config, currentTag) ? (
                              <span
                                className={
                                  currentTag
                                    ? "tag-picker-note"
                                    : "tag-picker-missing"
                                }
                              >
                                当前：{currentTag || "未设置"}
                              </span>
                            ) : undefined
                          }
                        />
                      ) : (
                        !tagData.error && !config.error && <PanelLoading />
                      ))}
                    {mode === "split_journey" && (
                      <JourneyPanel
                        draft={draft}
                        session={session}
                        actions={actions}
                        interaction={interaction}
                        d={d}
                        settings={settings}
                      />
                    )}
                  </fieldset>
                  <EditFooter
                    draft={draft}
                    session={session}
                    actions={actions}
                    interaction={interaction}
                    overlay={overlay}
                  />
                </>
              )}
            </section>
          )}
          {preview && !directSave && mode === "split_journey" && (
            <JourneyPreview draft={draft} session={session} preview={preview} />
          )}
          {displayed && (view === "display" || !!mode) && (
            <TrackEditorMap
              key={entryId}
              geometry={displayed}
              active={visible && (view !== "history" || !!preview)}
              readOnly
              segmentColors={
                mode === "split_journey"
                  ? Object.fromEntries(
                      Object.entries(assign).map(([id, group]) => [
                        id,
                        journeyColors[group % journeyColors.length]!,
                      ]),
                    )
                  : drawSegmentColors
              }
              onPick={pick}
              selectedSegment={
                view === "display" && !mode
                  ? segmentId
                  : mode === "draw" && drawing.length && !preview
                    ? "new-drawing"
                    : mode === "split_segment" ||
                        mode === "prune" ||
                        (mode === "split_journey" && !preview)
                      ? segmentId
                      : undefined
              }
            />
          )}
        </>
      )}
    </div>
  );
}
export default function TrackEditorView(props: EditorProps) {
  return props.view === "history" ? (
    <TrackHistory
      onEntryChange={props.onEntryChange}
      entryId={props.initialEntry}
      active={props.active ?? true}
    />
  ) : (
    <TrackEditor {...props} />
  );
}
