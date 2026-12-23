import type { MapState } from "../../shared/map-state.js";
import type { MapConfig } from "../../shared/map.js";
import type { useOverview } from "../overview/overview.js";
import type { usePrintSession } from "../print/print-session.js";
import type { Dispatch, SetStateAction } from "react";
export type Bootstrap = {
  config: MapConfig;
  state: MapState;
  initialArchive: string;
};
export type Overview = ReturnType<typeof useOverview>;
export type PrintSession = ReturnType<typeof usePrintSession>;
export type MapError = Dispatch<SetStateAction<string>>;
