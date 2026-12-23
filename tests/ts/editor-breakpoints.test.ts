import { expect, it } from "vitest";
import {
  updateBreakpoints,
  type BreakpointState,
} from "../../src/web/editor/segments/breakpoints.js";

it("keeps annotated manual breakpoints when detection returns the same point", () => {
  const state: BreakpointState = { breakpoints: new Map() };
  const picked = updateBreakpoints(state, { type: "toggle", point: 3 });
  const annotated = updateBreakpoints(picked, {
    type: "classify",
    point: 3,
    reason: "tunnel",
  });
  const candidate = {
    after_point_index: 6,
    seconds: 25,
    meters: 500,
    time_ratio: 4,
    distance_ratio: 7,
  };
  const found = updateBreakpoints(annotated, {
    type: "detect",
    points: [3, 6, 6],
    candidates: [candidate],
  });
  expect(found.breakpoints.get(3)).toEqual({
    automatic: false,
    reason: "tunnel",
  });
  expect(found.breakpoints.get(6)).toEqual({ automatic: true, candidate });
  expect(picked.breakpoints.get(3)).toEqual({ automatic: false });
  expect(state.breakpoints.size).toBe(0);
});
it("clears the location only when its breakpoint is removed or the selection resets", () => {
  const state = updateBreakpoints(
    { breakpoints: new Map() },
    { type: "detect", points: [0, 1] },
  );
  const located = updateBreakpoints(state, { type: "locate", point: 0 });
  const other = updateBreakpoints(located, { type: "remove", point: 1 });
  expect(other.locatedBreak).toBe(0);
  expect(
    updateBreakpoints(other, { type: "remove", point: 0 }).locatedBreak,
  ).toBeUndefined();
  expect(updateBreakpoints(located, { type: "reset" })).toEqual({
    breakpoints: new Map(),
  });
});
