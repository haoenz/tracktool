import { DEFAULT_EXPORT_CACHE_MIB } from "../../shared/collection-export.js";
import { AppError } from "../../domain/errors.js";
import Database from "better-sqlite3";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  constants,
  crc32,
  deflateRawSync,
  inflateRawSync,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";
import { digest } from "../durable-files.js";
import type { KmlBody } from "../xml/display.js";
import type { CompressedMember } from "./zip.js";
import { hashJson } from "./identity.js";

// This file is disposable and never part of the archive or a backup.

const evictOldest = `DELETE FROM fragments WHERE rowid IN (
        SELECT rowid FROM fragments ORDER BY used LIMIT (SELECT 1+count(*)/10 FROM fragments))`;
const filename = "collections-v1.sqlite3";
export type ZipProfile = { codec: "deflate" | "zstd"; level: number };
type Layout = {
  body?: KmlBody;
  encoding: ZipProfile;
  digest: string;
  crc: number;
};
export type Part = {
  bytes: number;
  content?: Buffer;
  body?: KmlBody;
  compressed?: CompressedMember;
};
const defaultEncoding: ZipProfile = { codec: "deflate", level: 1 };

type Hit = {
  layout: string;
  bytes: number;
  checksum: string;
  stamp: string;
  used: number;
};

function connect(
  file: string,
  capacity: number,
  repair = true,
): Database.Database {
  const db = new Database(file, { timeout: 100 });
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    const page = Number(db.pragma("page_size", { simple: true }));

    db.exec(`CREATE TABLE IF NOT EXISTS fragments (
      archive TEXT NOT NULL, entry TEXT NOT NULL, source TEXT NOT NULL,
      light INTEGER NOT NULL, bytes INTEGER NOT NULL, checksum TEXT NOT NULL,
      stamp TEXT NOT NULL, used INTEGER NOT NULL, payload BLOB NOT NULL, layout TEXT,
      PRIMARY KEY(archive, entry, light)
    );
    CREATE INDEX IF NOT EXISTS by_age ON fragments(used)`);
    // The old regular fragments were folders, not standalone KML documents.
    if (
      !(db.pragma("table_info(fragments)") as { name: string }[]).some(
        (column) => column.name === "layout",
      )
    )
      db.exec("ALTER TABLE fragments ADD COLUMN layout TEXT");
    // SQLite cannot lower max_page_count below the current file size.
    // Reclaim old entries in batches and compact only after a limit decrease.
    const limit = Math.floor(capacity / page);
    const pages = (name: string) => Number(db.pragma(name, { simple: true }));
    if (pages("page_count") > limit) {
      const evict = db.prepare(evictOldest);
      while (pages("page_count") - pages("freelist_count") > limit) {
        if (!evict.run().changes) break;
      }
      db.exec("VACUUM");
    }
    if (pages(`max_page_count = ${limit}`) > limit) {
      throw new AppError("TOOL", "无法缩小导出缓存");
    }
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
      return connect(file, capacity, false);
    }
    throw error;
  }
}

export class CollectionCache {
  private readonly lookup;
  private readonly insert;
  private readonly payload;
  private readonly touches = new Set<string>();

  private constructor(
    private readonly db: Database.Database,
    private readonly archive: string,
    private readonly capacity: number,
  ) {
    this.lookup =
      db.prepare(`SELECT bytes,checksum,stamp,used,layout FROM fragments
      WHERE archive=? AND entry=? AND light=? AND source=?`);
    this.payload = db
      .prepare(
        `SELECT payload FROM fragments
      WHERE archive=? AND entry=? AND light=? AND stamp=?`,
      )
      .pluck();
    this.insert = db.prepare(`INSERT OR REPLACE INTO fragments
      (archive,entry,source,light,bytes,checksum,stamp,used,payload,layout)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
  }

  static open(
    dir: string | undefined,
    file: string,
    capacityMiB = DEFAULT_EXPORT_CACHE_MIB,
  ) {
    if (!dir) return;
    let db: Database.Database | undefined;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const capacity = capacityMiB * 1024 * 1024;
      db = connect(path.join(dir, filename), capacity);
      return new CollectionCache(db, hashJson(file), capacity);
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

  read(
    entry: string,
    source: string,
    light: boolean,
    writing: boolean,
    zip?: ZipProfile,
  ): Part | undefined {
    try {
      const hit = this.lookup.get(this.archive, entry, +light, source) as
        Hit | undefined;
      if (
        !hit ||
        hit.stamp !==
          hashJson([source, light, hit.bytes, hit.checksum, hit.layout])
      )
        return;
      if (Date.now() - hit.used > 3600_000) this.touches.add(entry);
      const {
        body,
        encoding,
        digest: packedHash,
        crc,
      } = JSON.parse(hit.layout) as Layout;
      const repack =
        zip && (zip.codec !== encoding.codec || zip.level !== encoding.level);
      if (!writing && (light || body || zip) && !repack)
        return { bytes: hit.bytes, body };
      // Match the stamp so a concurrent format change cannot mix two rows.
      const payload = this.payload.get(
        this.archive,
        entry,
        +light,
        hit.stamp,
      ) as Buffer | undefined;
      if (!payload || digest(payload) !== packedHash) return;
      // The stamp covers CRC and sizes, and the verified compressed digest
      // lets ZIP copy the native stream without even inflating the member.
      if (zip && !repack)
        return {
          bytes: hit.bytes,
          body,
          compressed: {
            payload,
            crc32: crc,
            uncompressedSize: hit.bytes,
            checksum: hit.checksum,
          },
        };
      const decode =
        encoding.codec === "zstd" ? zstdDecompressSync : inflateRawSync;
      const content = decode(payload, {
        maxOutputLength: Math.max(1, hit.bytes),
      });
      if (content.length !== hit.bytes || digest(content) !== hit.checksum)
        return;
      const compressed = repack
        ? this.write(entry, source, light, content, body, zip)
        : undefined;
      return { bytes: hit.bytes, content, body, compressed };
    } catch {
      /* Regenerate a corrupt or unreadable fragment from the snapshot. */
    }
    return;
  }

  write(
    entry: string,
    source: string,
    light: boolean,
    content: Buffer,
    body?: KmlBody,
    zip?: ZipProfile,
  ) {
    try {
      // A profile change replaces the same payload instead of keeping a copy
      // per compression preset. ZIP can consume this exact stream directly.
      const encoding = zip ?? defaultEncoding;
      const payload =
        encoding.codec === "zstd"
          ? zstdCompressSync(content, {
              pledgedSrcSize: content.length,
              params: {
                [constants.ZSTD_c_compressionLevel]: encoding.level,
                [constants.ZSTD_c_nbWorkers]: 0,
              },
            })
          : deflateRawSync(content, { level: encoding.level });
      if (payload.length > this.capacity / 2) return;
      const checksum = digest(content);
      const crc = crc32(content);
      const layout = JSON.stringify({
        crc,
        body,
        encoding,
        digest: digest(payload),
      } satisfies Layout);
      const stamp = hashJson([source, light, content.length, checksum, layout]);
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
          layout,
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
        this.db.exec(evictOldest);
        save();
      }
      return zip
        ? { payload, crc32: crc, uncompressedSize: content.length, checksum }
        : undefined;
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
