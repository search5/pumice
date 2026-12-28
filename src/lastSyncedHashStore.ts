import { prefixRange } from "./idbPrefixRange";
// Tracks, per path, the content hash both this device and the server last agreed on -- the "base"
// version a 3-way merge (see syncClient.ts's mergeConflict logic) diffs local/remote changes
// against. Deliberately separate from ContentHashCache: that cache is invalidated by mtime/size
// changes (it exists to skip re-hashing unchanged files), but this one must keep reflecting the
// last *confirmed sync* regardless of any local edits made since -- it's only ever updated by an
// actual successful upload ack or a successful non-conflict download.
export class LastSyncedHashStore {
  private db: IDBDatabase | null = null;

  // scope: the vault's id -- IndexedDB is shared by every vault open in the app (same origin;
  // Obsidian core names its own databases `${appId}-...` for the same reason).
  async init(scope?: string): Promise<void> {
    const dbName = scope ? `pumice-last-synced-hash-${scope}` : "pumice-last-synced-hash";
    this.db = await new Promise((resolve) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("hashes")) db.createObjectStore("hashes");
      };
      req.onerror = () => resolve(null);
      req.onsuccess = () => resolve(req.result);
    });
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  // The encryption key (fingerprint; "" without E2EE) the hashes written from now on are under --
  // set by SyncClient. A hash is only comparable with one made under the same key.
  keyFingerprint = "";

  // The whole record: the merge base (hash) and the server's hash this device saw (serverHash),
  // each with the key fingerprint it was written under (absent on records from before 0.0.39).
  // Also the mtime the server holds for the merge-base content (mtimeMs, see serverMtimePin.ts).
  getEntry(path: string): Promise<{ hash?: string; mtimeMs?: number; serverHash?: string; fp?: string; serverFp?: string } | null> {
    return new Promise((resolve) => {
      if (!this.db) return resolve(null);
      try {
        const req = this.db.transaction("hashes", "readonly").objectStore("hashes").get(path);
        req.onsuccess = () =>
          resolve((req.result as { hash?: string; mtimeMs?: number; serverHash?: string; fp?: string; serverFp?: string } | undefined) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  get(path: string): Promise<string | null> {
    return new Promise((resolve) => {
      if (!this.db) return resolve(null);
      try {
        const req = this.db.transaction("hashes", "readonly").objectStore("hashes").get(path);
        req.onsuccess = () => resolve((req.result as { hash: string } | undefined)?.hash ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  // Copies entries from an old database (the pre-scoping shared one) for the paths `keep` accepts,
  // never overwriting an entry this store already has. Resolves with the number copied; a missing
  // old database is left uncreated (0). -1: this store isn't usable; -2: the old one couldn't be
  // read (or the copy didn't finish) -- worth trying again, nothing is marked done.
  importLegacy(legacyName: string, keep: (path: string) => boolean): Promise<number> {
    return new Promise((resolveOnce) => {
      // Settles exactly once, whichever path ends it; every callback is guarded, so a throw in
      // one (a closed database, a cursor error) is -2 rather than a promise left pending.
      let settled = false;
      let legacy: IDBDatabase | null = null;
      const resolve = (n: number): void => {
        if (settled) return;
        settled = true;
        try {
          legacy?.close();
        } catch {
          /* already closed */
        }
        resolveOnce(n);
      };
      const guard =
        <A extends unknown[]>(fn: (...args: A) => void) =>
        (...args: A): void => {
          try {
            fn(...args);
          } catch {
            resolve(-2);
          }
        };
      // -1: this store isn't usable, so nothing was tried (the caller should try again later).
      if (!this.db) return resolve(-1);
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(legacyName);
      } catch {
        return resolve(-2);
      }
      let absent = false;
      req.onupgradeneeded = guard(() => {
        absent = true; // didn't exist: don't create it
        req.transaction?.abort();
      });
      req.onerror = guard(() => resolve(absent ? 0 : -2));
      req.onblocked = guard(() => resolve(-2));
      req.onsuccess = guard(() => {
        legacy = req.result;
        if (!legacy.objectStoreNames.contains("hashes")) return resolve(0);
        const entries: Array<[string, unknown]> = [];
        const cursorReq = legacy.transaction("hashes", "readonly").objectStore("hashes").openCursor();
        cursorReq.onerror = guard(() => resolve(-2));
        cursorReq.onsuccess = guard(() => {
          const cursor = cursorReq.result;
          if (cursor) {
            if (typeof cursor.key === "string" && keep(cursor.key)) entries.push([cursor.key, cursor.value]);
            cursor.continue();
            return;
          }
          if (!this.db) return resolve(-2);
          if (entries.length === 0) return resolve(0);
          let copied = 0;
          const tx = this.db.transaction("hashes", "readwrite");
          const store = tx.objectStore("hashes");
          for (const [key, value] of entries) {
            const add = store.add(value, key);
            add.onsuccess = () => copied++;
            add.onerror = (e) => {
              // Already there: keep the newer entry -- and don't let this abort the rest.
              e.preventDefault();
              e.stopPropagation();
            };
          }
          tx.oncomplete = () => resolve(copied);
          tx.onabort = () => resolve(-2); // not all copied: worth another try (add never overwrites)
        });
      });
    });
  }

  // Merge bases (only) for several paths in one transaction; paths with none are absent.
  getMany(paths: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    return new Promise((resolve) => {
      if (!this.db || paths.length === 0) return resolve(out);
      try {
        const store = this.db.transaction("hashes", "readonly").objectStore("hashes");
        let remaining = paths.length;
        for (const p of paths) {
          const req = store.get(p);
          req.onsuccess = () => {
            const h = (req.result as { hash?: string } | undefined)?.hash;
            if (h) out.set(p, h);
            if (--remaining === 0) resolve(out);
          };
          req.onerror = () => {
            if (--remaining === 0) resolve(out);
          };
        }
      } catch {
        resolve(out);
      }
    });
  }

  // The server's hash for each path as this device last saw it: a hash recorded with
  // setServerHash() (the server copy was seen but not adopted as the merge base -- a merged or
  // kept-local download), else the merge base itself. Paths with neither are absent.
  getServerHashes(paths: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    return new Promise((resolve) => {
      if (!this.db || paths.length === 0) return resolve(out);
      try {
        const store = this.db.transaction("hashes", "readonly").objectStore("hashes");
        let remaining = paths.length;
        for (const p of paths) {
          const req = store.get(p);
          req.onsuccess = () => {
            const v = req.result as { hash?: string; serverHash?: string; fp?: string; serverFp?: string } | undefined;
            // Only hashes made under the current key (a record from before keys were recorded
            // counts as current): another key's hash never matches the server's version.
            const sameKey = (f: string | undefined): boolean => f === undefined || f === this.keyFingerprint;
            const h = (v?.serverHash && sameKey(v.serverFp) ? v.serverHash : undefined) ?? (v?.hash && sameKey(v.fp) ? v.hash : undefined);
            if (h) out.set(p, h);
            if (--remaining === 0) resolve(out);
          };
          req.onerror = () => {
            if (--remaining === 0) resolve(out);
          };
        }
      } catch {
        resolve(out);
      }
    });
  }

  // Records the server's current hash for a path whose download this device saw but didn't adopt
  // as-is (merged into the local version, or local kept under client-wins): the merge base stays,
  // but a later delete of the path must still recognize that server copy as one this device saw.
  setServerHash(path: string, serverHash: string): void {
    if (!this.db) return;
    // The key at the time of the call: the read below completes later.
    const serverFp = this.keyFingerprint;
    try {
      const store = this.db.transaction("hashes", "readwrite").objectStore("hashes");
      const req = store.get(path);
      req.onsuccess = () => {
        const value = (req.result as Record<string, unknown> | undefined) ?? {};
        store.put({ ...value, serverHash, serverFp }, path);
      };
    } catch {
      /* best-effort */
    }
  }

  // Several merge bases in one transaction.
  setMany(entries: Array<[string, string]>): void {
    if (!this.db || entries.length === 0) return;
    try {
      const store = this.db.transaction("hashes", "readwrite").objectStore("hashes");
      const now = Date.now();
      for (const [path, hash] of entries) store.put({ hash, syncedAtMs: now, fp: this.keyFingerprint }, path);
    } catch {
      /* best-effort */
    }
  }

  // mtimeMs: the mtime the server holds for this content (see serverMtimePin.ts), when known.
  set(path: string, hash: string, mtimeMs?: number): void {
    if (!this.db) return;
    try {
      this.db
        .transaction("hashes", "readwrite")
        .objectStore("hashes")
        .put({ hash, syncedAtMs: Date.now(), fp: this.keyFingerprint, ...(mtimeMs !== undefined ? { mtimeMs } : {}) }, path);
    } catch {
      /* best-effort -- a failed write just means the next conflict on this path skips merging */
    }
  }

  // Called when a path stops existing (local delete, or a server deletion applied locally): a
  // stale entry would otherwise serve as the merge base of a later, unrelated note at that path.
  delete(path: string): void {
    if (!this.db) return;
    try {
      this.db.transaction("hashes", "readwrite").objectStore("hashes").delete(path);
    } catch {
      /* best-effort */
    }
  }

  // Drops every entry under a deleted folder (prefix includes the trailing "/").
  deletePrefix(prefix: string): void {
    if (!this.db) return;
    try {
      const range = prefixRange(prefix);
      if (!range) return;
      this.db.transaction("hashes", "readwrite").objectStore("hashes").delete(range);
    } catch {
      /* best-effort */
    }
  }
}
