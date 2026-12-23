import { DriftReviewList } from "./drift-review.js";
import type { EditDraft } from "../use-edit-draft.js";
import type { EditInteraction } from "../use-edit-interaction.js";
import type { EditOverlay } from "../edit-overlay.js";
export function PrunePanel({
  draft,
  interaction,
  overlay,
}: {
  draft: EditDraft;
  interaction: EditInteraction;
  overlay: EditOverlay;
}) {
  const {
    start,
    end,
    rangeAnchor,
    review,
    setReview,
    pruneRanges,
    pruneCount,
  } = draft;
  const { locateRange } = interaction;
  const { selectedGeometry } = overlay;

  return (
    <>
      {review ? (
        <>
          <p
            role="status"
            className={
              pruneCount
                ? "text-xs text-destructive"
                : "text-xs text-muted-foreground"
            }
          >
            {`发现${review.ranges.length}段可能的漂移，`}
            {pruneCount > 0 &&
              pruneRanges.length < review.ranges.length &&
              `已选${pruneRanges.length}段，`}
            {pruneCount ? `将删除${pruneCount}个轨迹点` : "未选择删除范围"}
          </p>
          <DriftReviewList
            review={review}
            segment={selectedGeometry}
            onChange={setReview}
            onLocate={(range) => {
              setReview({ ...review, located: range });
              locateRange(Math.max(0, range.start - 1), range.end + 1);
            }}
          />
        </>
      ) : rangeAnchor.current !== undefined ? (
        <p>请选择删除范围的终点。</p>
      ) : end > start ? (
        <p className="text-xs text-destructive">{`将删除${pruneCount}个轨迹点`}</p>
      ) : (
        <p>请在地图选择删除范围的起点，然后选择终点。</p>
      )}
    </>
  );
}
