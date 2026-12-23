import type { Presentation, TrackDetail } from "../../../shared/track-edit.js";
import { journeyName, SplitJourneyEditor } from "./split-journey-editor.js";
import type { EditDraft } from "../use-edit-draft.js";
import type { EditSession } from "../use-edit-session.js";
import type { EditActions } from "../edit-actions.js";
import type { EditInteraction } from "../use-edit-interaction.js";
export function JourneyPanel({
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
  const { segmentId, setSegment, journeys, setJourneys } = draft;
  const { busy, config, active, preview } = session;
  const { assign, splitError, tagCategory, journeyPath } = actions;
  const { locateSegment } = interaction;

  return (
    <SplitJourneyEditor
      journeys={journeys}
      assignments={assign}
      segments={settings.order.flatMap((id) => {
        const segment = d.segments.find((s) => s.segment_id === id);
        return segment ? [segment] : [];
      })}
      selected={segmentId}
      config={config.data?.config}
      disabled={busy || active || !!preview}
      error={splitError}
      onName={(index, name) => {
        setJourneys(
          journeys.map((j, i) =>
            i === index ? { ...j, path: journeyPath(name, j.category) } : j,
          ),
        );
      }}
      onTag={(index, value) => {
        const category = tagCategory(value);
        setJourneys(
          journeys.map((j, i) =>
            i === index
              ? {
                  ...j,
                  tag: value,
                  category,
                  path: journeyPath(journeyName(j), category),
                }
              : j,
          ),
        );
      }}
      onLocate={(id) => {
        setSegment(id);
        locateSegment(id);
      }}
      onSplit={(id) => {
        if (journeys.some((j) => j.startSegmentId === id)) return;
        const group = assign[id];
        if (group === undefined) return;
        let number = journeys.length + 1;
        const baseName = d.entry.path
          .split("/")
          .at(-1)!
          .replace(/\.kml$/i, "");
        while (
          journeys.some((j) => journeyName(j) === `${baseName}-行程${number}`)
        )
          number++;
        setJourneys([
          ...journeys.slice(0, group + 1),
          {
            startSegmentId: id,
            path: journeyPath(`${baseName}-行程${number}`, d.entry.category),
            category: d.entry.category,
          },
          ...journeys.slice(group + 1),
        ]);
      }}
      onMerge={(index) => {
        if (index < 1) return;
        setJourneys(journeys.filter((_, i) => i !== index));
      }}
    />
  );
}
