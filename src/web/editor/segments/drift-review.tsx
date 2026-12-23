import { LocateFixed } from "lucide-react";
import { useId, useMemo } from "react";
import type { EditGeometry, PointRange } from "../../../shared/track-edit.js";
import { Button } from "../../components/controls/button.js";
import { Checkbox } from "../../components/controls/checkbox.js";
import { maxDeviationMeters } from "../../../shared/arc-distance.js";
import { formatDistance } from "../edit-distance.js";

export type DriftReview = {
  ranges: PointRange[];
  selected: Set<number>;
  located?: PointRange;
};

const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function timeRange(times: number[] | undefined, { start, end }: PointRange) {
  const first = times?.[start],
    last = times?.[end - 1];
  if (first === undefined || last === undefined)
    return start + 1 === end ? `第 ${end} 点` : `第 ${start + 1}–${end} 点`;
  const from = new Date(Math.floor(first / 1000));
  const to = new Date(Math.floor(last / 1000));
  if (start + 1 === end) return clock.format(from);
  if (from.toDateString() !== to.toDateString())
    return `${from.toLocaleDateString("zh-CN")} ${clock.format(from)} – ${to.toLocaleDateString("zh-CN")} ${clock.format(to)}`;
  return `${clock.format(from)}–${clock.format(to)}`;
}

export function DriftReviewList({
  review,
  segment,
  onChange,
  onLocate,
}: {
  review: DriftReview;
  segment?: EditGeometry["segments"][number];
  onChange: (review: DriftReview) => void;
  onLocate: (range: PointRange) => void;
}) {
  const { ranges, selected, located } = review;
  const rows = useMemo(
    () =>
      ranges.map((range) => {
        const { start, end } = range;
        const points = segment?.coordinates;
        const maximum =
          points && start > 0 && end < points.length
            ? maxDeviationMeters(start, end, (i) => points[i]!)
            : null;
        return {
          range,
          time: timeRange(segment?.time_us, range),
          distance: maximum === null ? "—" : formatDistance(maximum),
        };
      }),
    [ranges, segment],
  );
  const allId = useId();
  const all = selected.size === ranges.length;
  return (
    <section
      aria-label="可能的漂移"
      className="drift-review max-h-72 overflow-auto rounded-md border text-sm"
    >
      <div className="sticky top-0 z-10 flex items-center bg-muted text-xs">
        <Checkbox
          className="size-11 shrink-0 justify-center"
          id={allId}
          aria-label="全选漂移范围"
          checked={all || (selected.size ? "indeterminate" : false)}
          onCheckedChange={(checked) =>
            onChange({
              ranges,
              selected: new Set(checked ? ranges.map((r) => r.start) : []),
            })
          }
        />
        <div className="drift-columns flex-1">
          <label
            className="drift-compact col-span-2 w-fit cursor-pointer"
            htmlFor={allId}
          >
            全选
          </label>
          <span className="drift-wide col-start-2">时间范围</span>
          <span
            className="drift-wide text-right"
            title="范围内各点到前后两个保留点连线的最远距离"
          >
            最大偏离
          </span>
          <span className="drift-wide text-right">点数</span>
        </div>
      </div>
      <ol className="divide-y">
        {rows.map(({ range, time, distance }, i) => {
          const active = located?.start === range.start;
          return (
            <li
              key={range.start}
              className={`flex items-center ${active ? "bg-accent" : ""}`}
            >
              <Checkbox
                className="size-11 shrink-0 justify-center"
                aria-label={`删除漂移范围 ${i + 1}`}
                checked={selected.has(range.start)}
                onCheckedChange={(checked) => {
                  const next = new Set(selected);
                  if (checked) next.add(range.start);
                  else next.delete(range.start);
                  onChange({
                    ranges,
                    selected: next,
                    located: active && !checked ? undefined : located,
                  });
                }}
              />
              <Button
                variant="ghost"
                className="drift-columns min-w-0 flex-1 text-left font-normal tabular-nums"
                aria-label={`定位漂移范围 ${i + 1}，${time}，最大偏离 ${distance}，${range.end - range.start} 个点`}
                aria-pressed={active}
                disabled={!segment}
                onClick={() => onLocate(range)}
              >
                <LocateFixed
                  className={`row-span-2 size-4 ${active ? "text-primary" : "text-muted-foreground"}`}
                />
                <span>{time}</span>
                <span className="drift-wide text-right">{distance}</span>
                <span className="drift-wide text-right">
                  {range.end - range.start}
                </span>
                <span className="drift-compact col-start-2 text-xs text-muted-foreground">
                  最大偏离 {distance} · {range.end - range.start} 个点
                </span>
              </Button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
