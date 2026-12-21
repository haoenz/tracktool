import type Database from "better-sqlite3";
import type { Category } from "../../domain/archive.js";
import { AppError } from "../../domain/errors.js";
import { PARSER_VERSION } from "../track-index.js";
import type { DisplayCapture } from "../xml/display.js";
import {
  exportEncoding,
  type ExportOptions,
} from "../../shared/export-format.js";
import {
  CollectionCache,
  type Part,
  type ZipProfile,
} from "./collection-cache.js";
import { readTransaction } from "./database.js";
import {
  exportDisplay,
  lightweightLines,
  viewLines,
} from "./display-export.js";
import { hashJson } from "./identity.js";
import { DISPLAY_VERSION } from "./presentation.js";

export type Row = {
  id: string;
  path: string;
  category: Category | null;
  version_id: string;
  presentation_id: string;
  sha256: string;
  settings_sha256: string;
  manifest_status: "ready" | "unavailable";
};
export function exportRows(
  db: Database.Database,
  cache: CollectionCache | undefined,
  selected?: string[],
  check?: () => void,
) {
  const requested = selected && new Set(selected);
  // Only cache pruning needs the whole archive. Keep batch plans proportional
  // to the selection, including when it spans multiple pages.
  const subset = requested && !cache;
  const query = db.prepare(
    `SELECT e.id,e.path,e.category,e.version_id,e.presentation_id,e.sha256,e.settings_sha256,v.manifest_status
    FROM active_archive_entries e JOIN track_versions v ON v.id=e.version_id
    ${subset ? "WHERE e.path IN (SELECT value FROM json_each(?))" : ""}
    ORDER BY e.path`,
  );
  const all = (
    subset ? query.all(JSON.stringify(selected)) : query.all()
  ) as Row[];
  const rows =
    requested && !subset ? all.filter((row) => requested.has(row.path)) : all;
  if (requested && (!requested.size || rows.length !== requested.size))
    throw new AppError(
      "USER_INPUT",
      "部分所选轨迹已不存在，请返回列表重新选择",
    );
  const sources = new Map<string, string>();
  if (cache) {
    const { archive_id } = db
      .prepare("SELECT archive_id FROM archive_meta")
      .get() as { archive_id: string };
    // Bump the fragment version when either web serializer changes.
    for (const [index, row] of all.entries()) {
      if (index % 256 === 255) check?.();
      sources.set(
        row.id,
        hashJson([4, PARSER_VERSION, DISPLAY_VERSION, archive_id, row]),
      );
    }
    cache.prune(sources);
  }
  return { rows, sources };
}

export class ExportMembers {
  readonly rows: Row[];
  private readonly profile?: ZipProfile;
  private readonly sources: Map<string, string>;
  constructor(
    private readonly db: Database.Database,
    private readonly cache: CollectionCache | undefined,
    entries?: string[],
    check?: () => void,
    options?: ExportOptions,
  ) {
    if (options) {
      const { codec, level } = exportEncoding(options);
      if (codec === "deflate" || codec === "zstd")
        this.profile = { codec, level };
    }
    const { rows, sources } = exportRows(db, cache, entries, check);
    this.rows = rows;
    this.sources = sources;
  }

  complete(row: Row, writing: boolean, withLight?: (part: Part) => void): Part {
    const source = this.sources.get(row.id);
    const cached =
      source && this.cache?.read(row.id, source, false, writing, this.profile);
    if (cached) return cached;
    const capture: DisplayCapture = {};
    // Project the line geometry while the document is already open.
    if (withLight || (source && row.category))
      capture.onView = (view) => {
        const content = Buffer.from(viewLines(view));
        if (source) this.cache?.write(row.id, source, true, content);
        withLight?.({ bytes: content.length, content });
      };
    const content = exportDisplay(
      this.db,
      row.path,
      undefined,
      true,
      0,
      undefined,
      capture,
    );
    const compressed = source
      ? this.cache?.write(
          row.id,
          source,
          false,
          content,
          capture.body,
          this.profile,
        )
      : undefined;
    return { bytes: content.length, content, body: capture.body, compressed };
  }

  lightweight(row: Row, writing: boolean): Part {
    const source = this.sources.get(row.id);
    const cached = source && this.cache?.read(row.id, source, true, writing);
    if (cached) return cached;
    const content = Buffer.from(lightweightLines(this.db, row.path, false));
    if (source) this.cache?.write(row.id, source, true, content);
    return { bytes: content.length, content };
  }
}

export function prepareExport(
  file: string,
  entries?: string[],
  cacheDir?: string,
  check?: () => void,
  options?: ExportOptions,
  capacityMiB?: number,
) {
  const cache = CollectionCache.open(cacheDir, file, capacityMiB);
  if (!cache) return;
  try {
    readTransaction(file, (db) => {
      const members = new ExportMembers(db, cache, entries, check, options);
      for (const row of members.rows) {
        check?.();
        if (row.manifest_status !== "ready") continue;
        try {
          members.complete(row, false);
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "USER_INPUT")
            throw error;
        }
      }
      check?.();
    });
  } finally {
    cache.close();
  }
}
