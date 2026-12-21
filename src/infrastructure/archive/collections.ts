import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { XmlNode } from "libxml2-wasm";
import type {
  ArchiveRequest,
  ArchiveResult,
  Category,
} from "../../domain/archive.js";
import {
  collectionTargets,
  type CollectionOptions,
  type CollectionSizeRequest,
  type CollectionSizes,
} from "../../shared/collection-export.js";
import { filenameDate, memberDate } from "../../domain/archive.js";
import { AppError } from "../../domain/errors.js";
import { kmlOpening, xmlText } from "../../domain/kml-edit.js";
import { syncDirectory, temporary } from "../durable-files.js";
import type { PlacemarkSamples } from "../xml/placemark-samples.js";
import { DISPLAY_NS } from "../xml/display-metadata.js";
import { namespaces, withDocument } from "../xml/document.js";
import { readTransaction, snapshot, transaction } from "./database.js";
import { exportDisplay, lightweightLines } from "./display-export.js";
import { CollectionCache, type Part } from "./collection-cache.js";
import { ExportMembers, exportRows, type Row } from "./export-members.js";

const styles: Record<Category, [string, string]> = {
  Default: ["普通行程", "ff2257ff"],
  Train: ["火车行程", "ff413830"],
  Flight: ["飞机行程", "1ab5ad00"],
};
type Preparation = {
  cacheDir?: string;
  capacityMiB?: number;
  check?: () => void;
};
type Sink = (content: string | Buffer) => void;

const serialize = (nodes: XmlNode[]) =>
  nodes
    .map((node) => node.canonicalizeToString({ withComments: true }))
    .join("");

function folder(entry: string, nodes: XmlNode[]) {
  const name = path.basename(entry, path.extname(entry));
  return `<Folder><name>${xmlText(name)}</name>${serialize(nodes)}</Folder>`;
}

// Classic single-placemark exports group schemas and samples before all geometries.
function classicParts() {
  return {
    geometries: [] as string[],
    schemas: [] as string[],
    metadata: [] as string[],
    samples: [] as string[],
  };
}
function classicMember(
  db: Database.Database,
  row: Row,
  parts: ReturnType<typeof classicParts>,
  warnings: string[],
  options?: CollectionOptions,
) {
  const samples: PlacemarkSamples | undefined = options?.includePlacemarkSamples
    ? { data: [], links: [], warnings: [] }
    : undefined;
  const raw = exportDisplay(
    db,
    row.path,
    undefined,
    true,
    options?.rdpToleranceMeters,
    samples,
  );
  return withDocument(raw, (doc) => {
    const ns = { ...namespaces, kml: doc.root.namespaceUri, tt: DISPLAY_NS };
    const geometries = doc.find(
      "//kml:Placemark/*[self::kml:LineString or self::gx:Track or self::gx:MultiTrack or self::kml:MultiGeometry or self::kml:Point or self::kml:Polygon or self::kml:LinearRing or self::kml:Model]",
      ns,
    );
    parts.geometries.push(serialize(geometries));
    parts.schemas.push(serialize(doc.find("//kml:Document/kml:Schema", ns)));
    if (samples) {
      parts.samples.push(samples.data.join(""));
      parts.metadata.push(samples.links.join(""));
      for (const message of new Set(samples.warnings))
        warnings.push(`${row.path}：${message}`);
    }
    parts.metadata.push(serialize(doc.find("//tt:display", ns)));
    if (!options) return folder(row.path, doc.root.find("./*"));
  });
}

function output(write?: Sink) {
  let bytes = 0;
  const skipped = new Set<string>();
  return {
    skipped,
    writing: !!write,
    get bytes() {
      return bytes;
    },
    append(part: string | { bytes: number; content?: Buffer }) {
      if (typeof part === "string") {
        bytes += Buffer.byteLength(part);
        write?.(part);
      } else {
        bytes += part.bytes;
        if (write) write(part.content!);
      }
    },
  };
}
type Output = ReturnType<typeof output>;
type Layouts = { regular?: Output; light?: Output; classic?: Output };

class Collections {
  readonly warnings: string[] = [];
  readonly rows: Row[];
  private readonly members: ExportMembers;
  constructor(
    private readonly db: Database.Database,
    cache: CollectionCache | undefined,
    selected?: string[],
    private readonly check?: () => void,
  ) {
    this.members = new ExportMembers(db, cache, selected, check);
    this.rows = this.members.rows;
    for (const row of this.rows)
      if (!row.category)
        this.warnings.push(`Unclassified entry omitted: ${row.path}`);
  }

  private tryRow(row: Row, target: Output, run: () => void) {
    this.check?.();
    try {
      run();
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "USER_INPUT")
        throw error;
      target.skipped.add(row.path);
      this.warnings.push(`${row.path}: ${error.message}`);
    }
  }

  private regular(
    row: Row,
    writing: boolean,
    options?: CollectionOptions,
    withLight?: (part: Part) => void,
  ) {
    const part = options?.rdpToleranceMeters
      ? {
          content: exportDisplay(
            this.db,
            row.path,
            undefined,
            true,
            options.rdpToleranceMeters,
          ),
          body: undefined,
        }
      : this.members.complete(row, writing, withLight);
    if (!part.body)
      return withDocument(part.content!, (doc) =>
        folder(row.path, doc.root.find("./*")),
      );
    const { offset, length, declarations } = part.body;
    const name = path.basename(row.path, path.extname(row.path));
    const opening = Buffer.from(
      `<Folder${declarations}><name>${xmlText(name)}</name>`,
    );
    const closing = Buffer.from("</Folder>");
    const bytes = opening.length + length + closing.length;
    if (!writing) return { bytes };
    return {
      bytes,
      content: Buffer.concat([
        opening,
        part.content!.subarray(offset, offset + length),
        closing,
      ]),
    };
  }

  // Both layouts share the same wrappers in counting and writing mode. Prepare
  // both variants of each track together so either download can resume early.
  render(
    category: Category,
    { regular, light, classic }: Layouts,
    options?: CollectionOptions,
  ) {
    const rows = this.rows.filter((row) => row.category === category);
    const [name, color] = styles[category];
    const style = `<LineStyle><color>${color}</color><width>3</width></LineStyle>`;
    const placemark = `<Placemark><name>${name}</name><Style>${style}</Style>`;
    const end = "</MultiGeometry></Placemark></Document></kml>";
    const folders = new Map<string, string>();
    if (classic) {
      const parts = classicParts();
      for (const row of rows)
        this.tryRow(row, classic, () => {
          const xml = classicMember(
            this.db,
            row,
            parts,
            this.warnings,
            options,
          );
          if (xml) folders.set(row.id, xml);
        });
      classic.append(kmlOpening + "<Document>");
      for (const schema of parts.schemas) classic.append(schema);
      classic.append(placemark + "<ExtendedData>");
      for (const sample of parts.samples) classic.append(sample);
      for (const metadata of parts.metadata) classic.append(metadata);
      classic.append("</ExtendedData><MultiGeometry>");
      for (const geometry of parts.geometries) classic.append(geometry);
      classic.append(end);
    }
    if (!light && !regular) return;
    light?.append(
      `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="${namespaces.kml}"><Document>${placemark}<MultiGeometry>`,
    );
    regular?.append(
      `${kmlOpening}<Folder><name>${name}</name><Style id="${category}">${style}</Style>`,
    );
    // Keep path order in lightweight files. A comparison can visit the same
    // tracks in month order because the total byte count is independent of order.
    const months = Map.groupBy(rows, (row) =>
      regular ? memberDate(row.path)?.slice(0, 7).replace("-", "") : undefined,
    );
    const years = Map.groupBy(months, ([month]) => month?.slice(0, 4));
    for (const [year, groups] of years) {
      let yearOpen = false;
      for (const [month, entries] of groups) {
        let monthOpen = false;
        for (const row of entries) {
          let projected: Part | undefined;
          if (regular)
            this.tryRow(row, regular, () => {
              if (classic && !folders.has(row.id)) return;
              if (!month) filenameDate(row.path);
              const part = classic
                ? folders.get(row.id)!
                : this.regular(
                    row,
                    regular.writing,
                    options,
                    light
                      ? (part) => {
                          projected = part;
                        }
                      : undefined,
                  );
              if (!yearOpen) regular.append(`<Folder><name>${year}</name>`);
              if (!monthOpen) regular.append(`<Document><name>${month}</name>`);
              monthOpen = yearOpen = true;
              regular.append(part);
            });
          if (light)
            this.tryRow(row, light, () => {
              light.append(
                options?.keepAltitude
                  ? lightweightLines(this.db, row.path, true)
                  : (projected ?? this.members.lightweight(row, light.writing)),
              );
            });
        }
        if (monthOpen) regular?.append("</Document>");
      }
      if (yearOpen) regular?.append("</Folder>");
    }
    regular?.append("</Folder></kml>");
    light?.append(end);
  }
}

function includedCategories(
  rows: Row[],
  {
    categories,
    omitEmptyCategories,
  }: Pick<CollectionSizeRequest, "categories" | "omitEmptyCategories">,
) {
  if (!omitEmptyCategories) return categories;
  const present = new Set(rows.map((row) => row.category));
  return categories.filter((category) => present.has(category));
}

function targetsForRows(rows: Row[], collection?: CollectionOptions) {
  if (!collection?.omitEmptyCategories) return collectionTargets(collection);
  const categories = includedCategories(rows, collection);
  if (!categories.length)
    throw new AppError("USER_INPUT", "所选轨迹中没有可聚合导出的行程类别");
  return collectionTargets({ ...collection, categories });
}

export function plannedCollectionTargets(
  file: string,
  collection?: CollectionOptions,
  entries?: string[],
) {
  if (!collection?.omitEmptyCategories) return collectionTargets(collection);
  return readTransaction(file, (db) =>
    targetsForRows(exportRows(db, undefined, entries).rows, collection),
  );
}

export function collectionSizes(
  file: string,
  selection: CollectionSizeRequest,
  { cacheDir, capacityMiB, check }: Preparation = {},
): CollectionSizes {
  return readTransaction(file, (db) => {
    const cache = CollectionCache.open(cacheDir, file, capacityMiB);
    try {
      const collections = new Collections(db, cache, selection.entries, check);
      const categories = includedCategories(collections.rows, selection);
      const regular = output(),
        light = output();
      for (const category of categories)
        collections.render(category, { regular, light });
      check?.();
      return {
        regularBytes: regular.bytes,
        lightweightBytes: light.bytes,
        matched: collections.rows.filter(
          (row) => row.category && categories.includes(row.category),
        ).length,
        regularSkipped: regular.skipped.size,
        lightweightSkipped: light.skipped.size,
        sameEntries:
          regular.skipped.size === light.skipped.size &&
          [...regular.skipped].every((entry) => light.skipped.has(entry)),
      };
    } finally {
      cache?.close();
    }
  });
}

export async function rebuild(
  {
    database: file,
    output: directory,
    entries,
    collection,
  }: Extract<ArchiveRequest, { kind: "rebuild" }>,
  { cacheDir, capacityMiB, check }: Preparation = {},
): Promise<ArchiveResult> {
  const staged: { stage: string; target: string }[] = [];
  const handles = new Set<number>();
  function stageFile(name: string) {
    const target = path.join(directory, name),
      stage = temporary(target);
    const fd = openSync(stage, "wx");
    handles.add(fd);
    staged.push({ stage, target });
    return output((content) => writeFileSync(fd, content));
  }
  try {
    const { revision, warnings } = await snapshot(file, async (db) => {
      const { revision } = db
        .prepare("SELECT revision FROM archive_meta")
        .get() as { revision: number };
      const standard =
        collection &&
        (!collection.singlePlacemark || collection.lightweight) &&
        !collection.keepAltitude &&
        !collection.rdpToleranceMeters;
      const cache = standard
        ? CollectionCache.open(cacheDir, file, capacityMiB)
        : undefined;
      try {
        const collections = new Collections(db, cache, entries, check);
        mkdirSync(directory, { recursive: true });
        for (const [category, targets] of Map.groupBy(
          targetsForRows(collections.rows, collection),
          (target) => target.category,
        )) {
          const layouts: Layouts = {};
          for (const target of targets) {
            const out = stageFile(target.name);
            if (!target.singlePlacemark) layouts.regular = out;
            else if (collection?.lightweight) layouts.light = out;
            else layouts.classic = out;
          }
          collections.render(category, layouts, collection);
        }
        for (const fd of handles) {
          fsyncSync(fd);
          closeSync(fd);
          handles.delete(fd);
        }
        return { revision, warnings: collections.warnings };
      } finally {
        cache?.close();
      }
    });
    transaction(file, true, (db) => {
      check?.();
      const current = (
        db.prepare("SELECT revision FROM archive_meta").get() as {
          revision: number;
        }
      ).revision;
      if (current !== revision)
        throw new AppError(
          "USER_INPUT",
          "Archive changed during rebuild; run rebuild again",
        );
      for (const f of staged) renameSync(f.stage, f.target);
      syncDirectory(directory);
      if (!entries && !collection && directory === path.dirname(file))
        db.prepare("UPDATE archive_meta SET views_revision=?").run(revision);
    });
    return {
      message: "Collections rebuilt",
      paths: staged.map((f) => f.target),
      warnings,
    };
  } finally {
    for (const fd of handles) closeSync(fd);
    for (const f of staged) rmSync(f.stage, { force: true });
  }
}
