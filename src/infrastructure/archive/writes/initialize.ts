import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { ArchiveResult, Category } from "../../../domain/archive.js";
import { CATEGORIES } from "../../../domain/archive.js";
import { DEFAULTS, tagMap } from "../../../domain/config.js";
import { AppError } from "../../../domain/errors.js";
import type { XmlPort } from "../../../services/ports.js";
import {
  present,
  syncDirectory,
  syncFile,
  temporary,
} from "../../durable-files.js";
import { resolvePath } from "../../paths.js";
import { databasePath, rawObject } from "../database.js";
import { SCHEMA } from "../schema.js";
import { addVersionedEntry } from "../versions.js";
import { readZip } from "../zip.js";

export async function initializeArchive(
  xml: XmlPort,
  input: string,
  zip?: string,
): Promise<ArchiveResult> {
  const target = databasePath(input),
    directory = path.dirname(target);
  if (present(target))
    throw new AppError("USER_INPUT", `Database already exists: ${target}`);
  mkdirSync(directory, { recursive: true });
  const stage = temporary(target);
  const db = new Database(stage);
  let published = false;
  try {
    db.pragma("foreign_keys=ON");
    db.pragma("synchronous=FULL");
    db.exec("BEGIN");
    db.exec(SCHEMA);
    db.prepare(
      "INSERT INTO archive_meta(singleton,archive_id) VALUES (1,?)",
    ).run(randomUUID().replaceAll("-", ""));
    if (zip)
      await readZip(zip, async (name, bytes) => {
        let category: Category | null = CATEGORIES.includes(
          name.split("/")[0] as Category,
        )
          ? (name.split("/")[0] as Category)
          : null;
        if (!name.includes("/")) {
          try {
            category =
              (tagMap(DEFAULTS).get(
                (await xml.run(bytes, { kind: "content" })).content!.tag,
              ) as Category | undefined) ?? null;
          } catch (e) {
            if (!(e instanceof AppError) || e.code !== "USER_INPUT") throw e;
          }
        }
        addVersionedEntry(db, name, bytes, category, {
          container: resolvePath(zip),
          member: name,
          display_name: path.basename(name),
          source_role: "imported_file",
          evidence: {},
        });
      });
    if (
      db.pragma("integrity_check", { simple: true }) !== "ok" ||
      (db.pragma("foreign_key_check") as unknown[]).length
    )
      throw new AppError("USER_INPUT", "Database integrity check failed");
    for (const row of db
      .prepare("SELECT sha256 FROM kml_objects")
      .iterate() as Iterable<{ sha256: string }>)
      rawObject(db, row.sha256);
    db.exec("COMMIT");
    db.pragma("journal_mode=WAL");
    db.close();
    syncFile(stage);
    linkSync(stage, target);
    published = true;
    syncDirectory(directory);
    return {
      message: zip
        ? "ZIP imported; original bytes preserved"
        : "Archive initialized",
      paths: [target],
    };
  } catch (cause) {
    if (
      published &&
      present(stage) &&
      present(target) &&
      lstatSync(stage).ino === lstatSync(target).ino
    )
      unlinkSync(target);
    if (cause instanceof AppError) throw cause;
    throw new AppError(
      "USER_INPUT",
      "Archive initialization failed; no existing database replaced",
      { cause },
    );
  } finally {
    if (db.open) {
      if (db.inTransaction) db.exec("ROLLBACK");
      db.close();
    }
    for (const suffix of ["", "-journal", "-wal", "-shm"])
      rmSync(stage + suffix, { force: true });
  }
}
