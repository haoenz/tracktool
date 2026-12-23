import {
  createContext,
  useContext,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { SelectedTrack } from "../../shared/map.js";
export type Panel = "library" | "export" | "settings";
export type EditorStatus = "clean" | "dirty" | "saving";
export interface EditMap {
  tracks: SelectedTrack[];
  pick?: (p: [number, number]) => void;
  segment?: string;
  /** Serialized tracks of the last push, so re-renders compare once. */
  signature?: string;
}
export interface Workspace {
  showTunnels: boolean;
  editMap: Dispatch<SetStateAction<EditMap | undefined>>;
  fit: (tracks: SelectedTrack[]) => void;
  archive: string;
  editorStatus: (status: EditorStatus) => void;
  open: (panel: Panel, task?: string) => void;
  showTrack?: (id: string) => void;
  showTracks?: (ids: string[]) => void;
  refresh: (
    archive: string,
    options?: { quiet?: boolean; entryId?: string },
  ) => Promise<void>;
}
export const WorkspaceContext = createContext<Workspace | null>(null);
export function useWorkspace() {
  const context = useContext(WorkspaceContext);
  if (!context) throw new Error("Missing map workspace");
  return context;
}
