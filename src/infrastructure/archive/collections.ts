import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { XmlNode } from "libxml2-wasm";
import type {
  ArchiveRequest,
  ArchiveResult,
  Category,
} from "../../domain/archive.js";
import { collectionTargets } from "../../shared/collection-export.js";
import { filenameDate } from "../../domain/archive.js";
import { AppError } from "../../domain/errors.js";
import { kmlRoot, xmlText } from "../../domain/kml-edit.js";
import { syncDirectory, syncFile, temporary } from "../durable-files.js";
import type { PlacemarkSamples } from "../xml/placemark-samples.js";
import { DISPLAY_NS } from "../xml/display-metadata.js";
import { namespaces, withDocument } from "../xml/document.js";
import { snapshot, transaction } from "./database.js";
import { exportDisplay } from "./display-export.js";
const styles: Record<Category, [string, string]> = {
  Default: ["普通行程", "ff2257ff"],
  Train: ["火车行程", "ff413830"],
  Flight: ["飞机行程", "1ab5ad00"],
};
type CollectionParts = {
  months: Map<string, string[]>;
  geometries: string[];
  schemas: string[];
  metadata: string[];
  samples: string[];
};

const serialize = (nodes: XmlNode[]) =>
  nodes
    .map((node) => node.canonicalizeToString({ withComments: true }))
    .join("");

export async function rebuild({
  database: file,
  output,
  entries: selected,
  collection,
}: Extract<ArchiveRequest, { kind: "rebuild" }>): Promise<ArchiveResult> {
  const warnings: string[] = [];
  const staged: { stage: string; target: string }[] = [];
  try {
    const { revision, files } = await snapshot(file, async (db) => {
      const revision = (
        db.prepare("SELECT revision FROM archive_meta").get() as {
          revision: number;
        }
      ).revision;
      let rows = db
        .prepare(
          `SELECT path,sha256,category FROM active_archive_entries ORDER BY path`,
        )
        .all() as { path: string; sha256: string; category: Category | null }[];
      if (selected) {
        const requested = new Set(selected);
        rows = rows.filter((row) => requested.has(row.path));
        if (!requested.size || rows.length !== requested.size)
          throw new AppError(
            "USER_INPUT",
            "部分所选轨迹已不存在，请返回列表重新选择",
          );
      }
      const targets = collectionTargets(collection);
      const items = new Map<Category, CollectionParts>(
        targets.map(({ category }) => [
          category,
          {
            months: new Map(),
            geometries: [],
            schemas: [],
            metadata: [],
            samples: [],
          },
        ]),
      );
      for (const row of rows) {
        if (!row.category) {
          warnings.push(`Unclassified entry omitted: ${row.path}`);
          continue;
        }
        const group = items.get(row.category);
        if (!group) continue;
        try {
          const samples: PlacemarkSamples | undefined =
            collection?.singlePlacemark && collection.includePlacemarkSamples
              ? { data: [], links: [], warnings: [] }
              : undefined;
          const raw = exportDisplay(
            db,
            row.path,
            undefined,
            true,
            collection?.rdpToleranceMeters,
            samples,
          );
          withDocument(raw, (doc) => {
            if (collection?.singlePlacemark !== false) {
              const ns = {
                ...namespaces,
                kml: doc.root.namespaceUri,
                tt: DISPLAY_NS,
              };
              const geometries = doc.find(
                "//kml:Placemark/*[self::kml:LineString or self::gx:Track or self::gx:MultiTrack or self::kml:MultiGeometry or self::kml:Point or self::kml:Polygon or self::kml:LinearRing or self::kml:Model]",
                ns,
              );
              group.geometries.push(serialize(geometries));
              group.schemas.push(
                serialize(doc.find("//kml:Document/kml:Schema", ns)),
              );
              if (samples) {
                group.samples.push(samples.data.join(""));
                group.metadata.push(samples.links.join(""));
                for (const message of new Set(samples.warnings))
                  warnings.push(`${row.path}：${message}`);
              }
              group.metadata.push(serialize(doc.find("//tt:display", ns)));
            }
            if (!collection?.singlePlacemark) {
              const date = filenameDate(path.basename(row.path));
              const month = date.slice(0, 7).replace("-", "");
              const name = path.basename(row.path, path.extname(row.path));
              if (!group.months.has(month)) group.months.set(month, []);
              group.months
                .get(month)!
                .push(
                  `<Folder><name>${xmlText(name)}</name>${serialize(doc.root.find("./*"))}</Folder>`,
                );
            }
          });
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "USER_INPUT")
            throw error;
          warnings.push(`${row.path}: ${error.message}`);
        }
      }
      const files: { name: string; xml: string }[] = [];
      for (const { category, singlePlacemark, name: filename } of targets) {
        const { months, schemas, geometries, metadata, samples } =
          items.get(category)!;
        const [name, color] = styles[category];
        const lineStyle = `<LineStyle><color>${color}</color><width>3</width></LineStyle>`;
        if (singlePlacemark) {
          files.push({
            name: filename,
            xml: kmlRoot(
              `<Document>${schemas.join("")}<Placemark><name>${name}</name><Style>${lineStyle}</Style><ExtendedData>${samples.join("")}${metadata.join("")}</ExtendedData><MultiGeometry>${geometries.join("")}</MultiGeometry></Placemark></Document>`,
            ),
          });
          continue;
        }
        const years = new Map<string, string[]>();
        for (const [month, marks] of months) {
          const year = month.slice(0, 4);
          if (!years.has(year)) years.set(year, []);
          years
            .get(year)!
            .push(
              `<Document><name>${month}</name>${marks.join("")}</Document>`,
            );
        }
        const folders = [...years]
          .map(
            ([year, months]) =>
              `<Folder><name>${year}</name>${months.join("")}</Folder>`,
          )
          .join("");
        files.push({
          name: filename,
          xml: kmlRoot(
            `<Folder><name>${name}</name><Style id="${category}">${lineStyle}</Style>${folders}</Folder>`,
          ),
        });
      }
      return { revision, files };
    });
    mkdirSync(output, { recursive: true });
    for (const f of files) {
      // Versioned fragments were parsed and canonicalized individually above.
      // Only escaped wrapper text is added. A whole collection can exceed the
      // single-source XML limit; do not parse the entire library a second time.
      const target = path.join(output, f.name),
        stage = temporary(target);
      staged.push({ stage, target });
      writeFileSync(stage, f.xml, { flag: "wx" });
      syncFile(stage);
    }
    transaction(file, true, (db) => {
      // Rebuild is an explicit refresh: reject a stale snapshot before replacing any view.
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
      syncDirectory(output);
      if (!selected && !collection && output === path.dirname(file))
        db.prepare("UPDATE archive_meta SET views_revision=?").run(revision);
    });
    return {
      message: "Collections rebuilt",
      paths: staged.map((f) => f.target),
      warnings,
    };
  } finally {
    for (const f of staged) rmSync(f.stage, { force: true });
  }
}
