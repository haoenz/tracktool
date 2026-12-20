import Database from "better-sqlite3";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { digest } from "../durable-files.js";
import { hashJson } from "./identity.js";

// This file is disposable and never part of the archive or a backup.
const capacity = 512 * 1024 * 1024;
const filename = "collections-v1.sqlite3";
type Hit = {
  bytes: number;
  checksum: string;
  stamp: string;
  payload: Buffer | null;
  used: number;
};

function connect(file: string, repair = true): Database.Database {
  const db = new Database(file, { timeout: 100 });
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    const page = Number(db.pragma("page_size", { simple: true }));
    db.pragma(`max_page_count = ${Math.floor(capacity / page)}`);
    db.exec(`CREATE TABLE IF NOT EXISTS fragments (
      archive TEXT NOT NULL, entry TEXT NOT NULL, source TEXT NOT NULL,
      light INTEGER NOT NULL, bytes INTEGER NOT NULL, checksum TEXT NOT NULL,
      stamp TEXT NOT NULL, used INTEGER NOT NULL, payload BLOB NOT NULL,
      PRIMARY KEY(archive, entry, light)
    );
    CREATE INDEX IF NOT EXISTS by_age ON fragments(used)`);
    return db;
  } catch (error) {
    db.close();
    if (
      repair &&
      error instanceof Database.SqliteError &&
      ["SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(error.code)
    ) {
      for (const suffix of ["-wal", "-shm", ""])
        rmSync(file + suffix, { force: true });
      return connect(file, false);
    }
    throw error;
  }
}

export class CollectionCache {
  private readonly lookup;
  private readonly insert;
  private readonly touches = new Set<string>();

  private constructor(
    private readonly db: Database.Database,
    private readonly archive: string,
  ) {
    this.lookup = db.prepare(`SELECT bytes,checksum,stamp,used,
      CASE WHEN ? THEN payload END AS payload FROM fragments
      WHERE archive=? AND entry=? AND light=? AND source=?`);
    this.insert = db.prepare(`INSERT OR REPLACE INTO fragments
      (archive,entry,source,light,bytes,checksum,stamp,used,payload)
      VALUES (?,?,?,?,?,?,?,?,?)`);
  }

  static open(dir: string | undefined, file: string) {
    if (!dir) return;
    let db: Database.Database | undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      db = connect(path.join(dir, filename));
      return new CollectionCache(db, hashJson(file));
    } catch {
      db?.close();
      return;
    }
  }

  // Always use the entire active set here, even for a one-track export.
  prune(active: Map<string, string>) {
    try {
      const stale = (
        this.db
          .prepare("SELECT entry,source FROM fragments WHERE archive=?")
          .all(this.archive) as { entry: string; source: string }[]
      ).filter((row) => active.get(row.entry) !== row.source);
      if (!stale.length) return;
      const remove = this.db.prepare(
        "DELETE FROM fragments WHERE archive=? AND entry=? AND source=?",
      );
      this.db.transaction(() => {
        for (const row of stale)
          remove.run(this.archive, row.entry, row.source);
      })();
    } catch {
      /* Another worker may be publishing a fragment. */
    }
  }

  remove(entry: string) {
    try {
      this.db
        .prepare("DELETE FROM fragments WHERE archive=? AND entry=?")
        .run(this.archive, entry);
    } catch {
      /* The next snapshot will also prune deleted entries. */
    }
  }

  read(entry: string, source: string, light: boolean, writing: boolean) {
    try {
      const hit = this.lookup.get(
        +writing,
        this.archive,
        entry,
        +light,
        source,
      ) as Hit | undefined;
      if (
        !hit ||
        hit.stamp !== hashJson([source, light, hit.bytes, hit.checksum])
      )
        return;
      if (Date.now() - hit.used > 3600_000) this.touches.add(entry);
      // A comparison needs only the integrity-checked byte count.
      if (!writing) return { bytes: hit.bytes };
      const content = inflateSync(hit.payload!, {
        maxOutputLength: Math.max(1, hit.bytes),
      });
      if (content.length === hit.bytes && digest(content) === hit.checksum)
        return { bytes: hit.bytes, content };
    } catch {
      /* Regenerate a corrupt or unreadable fragment from the snapshot. */
    }
    return;
  }

  write(entry: string, source: string, light: boolean, content: Buffer) {
    try {
      const payload = deflateSync(content, { level: 1 });
      if (payload.length > capacity / 2) return;
      const checksum = digest(content);
      const stamp = hashJson([source, light, content.length, checksum]);
      const save = () =>
        this.insert.run(
          this.archive,
          entry,
          source,
          +light,
          content.length,
          checksum,
          stamp,
          Date.now(),
          payload,
        );
      try {
        save();
      } catch (error) {
        if (
          !(error instanceof Database.SqliteError) ||
          error.code !== "SQLITE_FULL"
        )
          throw error;
        // Free the oldest 10% in one batch. SQLite reuses their pages.
        this.db.exec(`DELETE FROM fragments WHERE rowid IN (
          SELECT rowid FROM fragments ORDER BY used LIMIT (SELECT 1+count(*)/10 FROM fragments))`);
        save();
      }
    } catch {
      /* Cache failures must never prevent a download. */
    }
  }

  close() {
    try {
      if (this.touches.size) {
        const touch = this.db.prepare(
          "UPDATE fragments SET used=? WHERE archive=? AND entry=?",
        );
        this.db.transaction(() => {
          for (const entry of this.touches)
            touch.run(Date.now(), this.archive, entry);
        })();
      }
    } catch {
      /* Recency is only an eviction hint. */
    } finally {
      this.db.close();
    }
  }
}
