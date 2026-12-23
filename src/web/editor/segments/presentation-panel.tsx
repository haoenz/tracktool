import type { Presentation, TrackDetail } from "../../../shared/track-edit.js";
import { DisplaySettings } from "../../settings/display-settings.js";
import { editTracks } from "../track-editor-map.js";
import { useWorkspace } from "../../app/workspace.js";
import type { EditDraft } from "../use-edit-draft.js";
import type { EditSession } from "../use-edit-session.js";
import type { EditActions } from "../edit-actions.js";
import type { EditInteraction } from "../use-edit-interaction.js";
export function PresentationPanel({
  draft,
  session,
  actions,
  interaction,
  d,
  settings,
}: {
  draft: EditDraft;
  session: EditSession;
  actions: EditActions;
  interaction: EditInteraction;
  d: TrackDetail;
  settings: Presentation;
}) {
  const {
    setMode,
    segmentId,
    setSegment,
    setAfter,
    setSettings,
    pendingDrawings,
    setPendingDrawings,
  } = draft;
  const { busy, geometry, active, run, make } = session;
  const { currentDirty, resetDraft, saveDrawings } = actions;
  const { locateTrack } = interaction;
  const workspace = useWorkspace();

  return (
    <DisplaySettings
      settings={settings}
      segments={d.segments}
      geometry={geometry.data}
      selected={segmentId}
      busy={busy || active}
      dirty={currentDirty}
      pending={pendingDrawings}
      onRemoveDrawing={(index) =>
        setPendingDrawings(pendingDrawings.filter((_, i) => i !== index))
      }
      onLocateDrawing={(index) =>
        workspace.fit(
          editTracks({
            segments: [
              {
                segment_id: "ux-add",
                coordinates: pendingDrawings[index]!.coordinates,
              },
            ],
            connections: [],
          }),
        )
      }
      insertDisabled={
        d.entry.state !== "active" || d.manifest_status !== "ready"
      }
      onInsert={(id) => {
        resetDraft();
        setAfter(id);
        setMode("draw");
        locateTrack();
      }}
      onChange={setSettings}
      onSelect={(id) => {
        setSegment(id);
        const segment = geometry.data?.segments.find(
          (s) => s.segment_id === id,
        );
        if (segment && !settings.ignored.includes(id))
          workspace.fit(editTracks({ segments: [segment], connections: [] }));
      }}
      onDiscard={() => {
        setPendingDrawings([]);
        resetDraft();
      }}
      onSave={() =>
        void run(() =>
          pendingDrawings.length
            ? saveDrawings()
            : make({ kind: "presentation", settings }),
        )
      }
    />
  );
}
