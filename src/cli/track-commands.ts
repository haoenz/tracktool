import {
  TrackList,
  TrackShow,
  TrackHistory,
  TrackOperation,
} from "./tracks/read.js";
import { TrackPreview, TrackApply } from "./tracks/edit.js";
import { TrackExport } from "./tracks/export.js";
import { TrackFillLocations, TrackLocations } from "./tracks/locations.js";

export const TRACK_COMMANDS = {
  "track:fill-locations": TrackFillLocations,
  "track:locations": TrackLocations,
  "track:list": TrackList,
  "track:show": TrackShow,
  "track:history": TrackHistory,
  "track:operation": TrackOperation,
  "track:preview": TrackPreview,
  "track:apply": TrackApply,
  "track:export": TrackExport,
  "track:export-display": TrackExport,
};
