export type Store = "maps" | "tracks";
export interface CacheItem {
  key: string;
  data: ArrayBuffer;
  expires?: number;
  checksum?: string;
}
interface Row extends CacheItem {
  used: number;
}
// Use the negative range of the existing LRU index for reproducible
// analysis results. They must be evicted before the samples they depend on.
function recency(key: string) {
  return key.startsWith("analysis/") ? Date.now() - 2 ** 42 : Date.now();
}
let opening: Promise<IDBDatabase> | undefined;
function database() {
  return (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("tracktool-resources", 1);
    req.onupgradeneeded = () => {
      for (const name of ["maps", "tracks"])
        req.result
          .createObjectStore(name, { keyPath: "key" })
          .createIndex("used", "used");
      req.result.createObjectStore("sizes");
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("本机缓存暂时不可用"));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      db.onclose = () => {
        opening = undefined;
      };
      resolve(db);
    };
  }).catch((error: unknown) => {
    opening = undefined;
    throw error;
  }));
}
function result<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function done(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("本机缓存操作失败"));
  });
}
export async function localKeys(store: Store) {
  const db = await database();
  return result(
    db.transaction(store).objectStore(store).getAllKeys(),
  ) as Promise<string[]>;
}
export async function localSize(store: Store) {
  const db = await database();
  return (
    (await result<number | undefined>(
      db.transaction("sizes").objectStore("sizes").get(store),
    )) ?? 0
  );
}
// A blocked database or a slow disk must never hold up the interactive map.
export async function localRead(store: Store, key: string, touch = true) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readRow(store, key, touch),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 800);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function readRow(store: Store, key: string, touch: boolean) {
  const db = await database();
  const tx = db.transaction(store, "readonly");
  const table = tx.objectStore(store);
  const row = await result<Row | undefined>(table.get(key));
  if (
    !row ||
    !(row.data instanceof ArrayBuffer) ||
    (row.expires !== undefined && row.expires <= Date.now())
  )
    return;
  // Keep concurrent viewport reads parallel. Refresh the LRU separately,
  // without reviving a value another tab has evicted or replaced.
  if (touch && row.used < recency(key) - 60_000) {
    const update = db.transaction(store, "readwrite").objectStore(store);
    const previous = update.get(key);
    previous.onsuccess = () => {
      const existing = previous.result as Row | undefined;
      if (existing?.used === row.used)
        update.put({ ...existing, used: recency(key) });
    };
  }
  return row;
}
export async function localWrite(
  store: Store,
  limit: number,
  items: CacheItem[] = [],
  remove: string[] = [],
  signal?: AbortSignal,
  requiredKey?: string,
) {
  const db = await database();
  signal?.throwIfAborted();
  const tx = db.transaction([store, "sizes"], "readwrite");
  const sizes = tx.objectStore("sizes"),
    table = tx.objectStore(store);
  const completion = done(tx);
  // Keep payloads, the LRU and accounting atomic across tabs.
  const guard = requiredKey ? table.getKey(requiredKey) : undefined;
  const get = sizes.get(store);
  get.onsuccess = () => {
    // A background computation may have finished after the cache was cleared.
    if (guard && !guard.result) return;
    let size = (get.result as number | undefined) ?? 0;
    if (!limit) {
      table.clear();
      sizes.put(0, store);
      return;
    }
    const updates = new Map<string, CacheItem | undefined>(
      remove.map((key) => [key, undefined]),
    );
    for (const item of items)
      if (item.data.byteLength <= limit) updates.set(item.key, item);
    for (const [key, item] of updates) {
      const previous = table.get(key);
      previous.onsuccess = () => {
        size -= (previous.result as Row | undefined)?.data.byteLength ?? 0;
      };
      if (item) {
        table.put({ ...item, used: recency(key) });
        size += item.data.byteLength;
      } else table.delete(key);
    }
    // Queue after all reads and replacements, scanning only when over budget.
    const barrier = table.count();
    barrier.onsuccess = () => {
      if (size <= limit) {
        sizes.put(size, store);
        return;
      }
      const oldest = table.index("used").openCursor();
      oldest.onsuccess = () => {
        const cursor = oldest.result;
        if (cursor && size > limit) {
          size -= (cursor.value as Row).data.byteLength;
          cursor.delete();
          cursor.continue();
        } else sizes.put(size, store);
      };
    };
  };
  await completion;
}

// Only read the small reference records. Reading all payloads on startup
// would materialize a potentially multi-gigabyte archive on the UI thread.
export async function localReferences(prefix: string) {
  const db = await database();
  const rows = await result<Row[]>(
    db
      .transaction("tracks")
      .objectStore("tracks")
      .getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")),
  );
  const decoder = new TextDecoder();
  const refs = new Map<string, string>();
  for (const row of rows) {
    if (!(row.data instanceof ArrayBuffer) || row.data.byteLength !== 64)
      continue;
    const hash = decoder.decode(row.data);
    if (/^[a-f0-9]{64}$/.test(hash))
      refs.set(row.key.slice(prefix.length), hash);
  }
  return refs;
}
