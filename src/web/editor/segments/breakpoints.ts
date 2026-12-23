import type { GapCandidate, GapReason } from "../../../shared/track-edit.js";
type Breakpoint = {
  automatic: boolean;
  candidate?: GapCandidate;
  reason?: GapReason;
};

export interface BreakpointState {
  breakpoints: Map<number, Breakpoint>;
  locatedBreak?: number;
}
type Action =
  | { type: "reset" }
  | { type: "locate"; point?: number }
  | { type: "toggle" | "remove"; point: number }
  | { type: "classify"; point: number; reason: GapReason | "unknown" }
  | { type: "detect"; points: number[]; candidates?: GapCandidate[] };

export function updateBreakpoints(
  state: BreakpointState,
  action: Action,
): BreakpointState {
  if (action.type === "reset") return { breakpoints: new Map() };
  if (action.type === "locate") return { ...state, locatedBreak: action.point };
  const breakpoints = new Map(state.breakpoints);
  if (action.type === "detect") {
    const byPoint = new Map(
      action.candidates?.map((point) => [point.after_point_index, point]),
    );
    for (const point of action.points) {
      // Repeated searches must preserve manual choices and annotations.
      if (!breakpoints.has(point))
        breakpoints.set(point, {
          automatic: true,
          candidate: byPoint.get(point),
        });
    }
    return { ...state, breakpoints };
  }
  const point = action.point;
  if (action.type === "classify") {
    const current = breakpoints.get(point);
    if (!current) return state;
    breakpoints.set(point, {
      ...current,
      reason: action.reason === "unknown" ? undefined : action.reason,
    });
    return { ...state, breakpoints };
  }
  if (!breakpoints.delete(point) && action.type === "toggle")
    breakpoints.set(point, { automatic: false });
  return {
    breakpoints,
    locatedBreak:
      action.type === "toggle" || state.locatedBreak === point
        ? undefined
        : state.locatedBreak,
  };
}

export const formatInterval = (seconds: number) => {
  const s = Math.round(seconds);
  if (s < 60) return `${s} 秒`;
  if (s >= 3600) return `${(s / 3600).toFixed(1)} 小时`;
  const minutes = Math.floor(s / 60);
  return s % 60 ? `${minutes} 分 ${s % 60} 秒` : `${minutes} 分钟`;
};
