import type { DeleteFault } from "../deletion.js";
import type { BackupFault } from "../full-backup.js";

export type FaultPoint =
  | Parameters<DeleteFault>[0]
  | Parameters<BackupFault>[0]
  | "push-entry-written"
  | "push-before-commit"
  | "target-durable"
  | "source-removed"
  | "before-export-publish"
  | "export-published"
  | "before-export-commit";
export type FaultHook = (point: FaultPoint) => void | Promise<void>;
