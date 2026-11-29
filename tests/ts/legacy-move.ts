import path from "node:path";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { transaction } from "../../dist/node/infrastructure/archive/database.js";
import { addEntry } from "../../dist/node/infrastructure/archive/writer.js";

export function seedLegacyMove(database: string, source: string) {
  transaction(database, true, (db) => {
    const entry = addEntry(
      db,
      path.basename(source),
      readFileSync(source),
      "Train",
    );
    db.prepare(
      "INSERT INTO file_operations(id,operation,entry_id,sha256,source,target,expected_generation) VALUES (?, 'push', ?, ?, ?, ?, 1)",
    ).run(
      randomUUID(),
      entry.id,
      entry.sha256,
      source,
      path.join(path.dirname(database), "Backup", path.basename(source)),
    );
  });
}
