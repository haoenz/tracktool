import type {
  DeletePreview,
  DeleteRequest,
  DeleteResult,
} from "../shared/archive-actions.js";
import type { CollectionOptions } from "../shared/collection-export.js";
import type { ExportOptions } from "../shared/export-format.js";
import { AppError } from "./errors.js";
export type Category = "Default" | "Train" | "Flight";
export const CATEGORIES: Category[] = ["Default", "Train", "Flight"];
export function memberName(name: string): string {
  if (
    !name ||
    [...name].some((c) => c.charCodeAt(0) < 32) ||
    /[\\:]/.test(name) ||
    name.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw new AppError("USER_INPUT", `Unsafe archive path: ${name}`);
  return name;
}
export function filenameDate(name: string): string {
  const date = /\d{4}-\d{2}-\d{2}/.exec(name)?.[0];
  if (!date)
    throw new AppError(
      "USER_INPUT",
      `Filename must contain YYYY-MM-DD: ${name}`,
    );
  return date;
}
export function entryName(name: string, category: string): string {
  const date = /\d{4}-\d{2}-\d{2}/.exec(name)?.[0];
  return memberName(`${category}/${date ? date.slice(0, 7) + "/" : ""}${name}`);
}
export type Content = { tag: string };
export type ArchiveInput = {
  source: string;
  category: Category | null;
  member: string;
  sha256: string;
};
export type ArchiveRequest =
  | { kind: "init"; directory: string; zip?: string }
  | { kind: "status" | "recover"; database: string }
  | {
      kind: "push";
      database: string;
      entries: ArchiveInput[];
    }
  | {
      kind: "download";
      database: string;
      name?: string;
      entry_id?: string;
      category?: Category;
      version_id?: string;
      output: string;
      preview?: boolean;
    }
  | {
      kind: "delete-preview";
      database: string;
      name?: string;
      entry_id?: string;
      category?: Category;
    }
  | { kind: "delete"; database: string; request: DeleteRequest }
  | {
      kind: "backup";
      exportOptions?: ExportOptions;
      database: string;
      output: string;
      entries?: string[];
      temporary?: boolean;
    }
  | { kind: "full-backup"; database: string; output: string }
  | { kind: "restore-backup"; backup: string; directory: string }
  | {
      kind: "rebuild";
      database: string;
      output: string;
      entries?: string[];
      collection?: CollectionOptions;
    };
export type ArchiveStatus = {
  schema: number;
  storage_revision: number;
  revision: number;
  entries: number;
  pending: number;
  export_revision: number | null;
  export_target: string | null;
  views_revision: number | null;
  export_fresh: boolean;
};
export type ArchiveResult = {
  message: string;
  warnings?: string[];
  status?: ArchiveStatus;
  paths?: string[];
  count?: number;
  imported?: { archiveId: string; entries: { id: string; created: boolean }[] };
  deletion_preview?: DeletePreview;
  deletion?: DeleteResult;
};
