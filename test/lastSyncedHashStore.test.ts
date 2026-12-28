import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LastSyncedHashStore } from "../src/lastSyncedHashStore";
import { prefixRange } from "../src/idbPrefixRange";

let store: LastSyncedHashStore;

beforeEach(async () => {
  indexedDB.deleteDatabase("pumice-last-synced-hash-vaultA");
  indexedDB.deleteDatabase("pumice-last-synced-hash-vaultB");
  store = new LastSyncedHashStore();
  await store.init("vaultA");
});

afterEach(() => {
  store.close();
});

// set()/delete() are fire-and-forget; a later transaction on the same store is ordered after them.
describe("LastSyncedHashStore", () => {
  it("delete() removes a path's hash", async () => {
    store.set("a.md", "h");
    store.delete("a.md");
    expect(await store.get("a.md")).toBeNull();
  });

  it("setServerHash() records the server's hash without moving the merge base; set() resets both", async () => {
    store.set("a.md", "base");
    store.setServerHash("a.md", "server");
    expect(await store.get("a.md")).toBe("base");
    expect(await store.getServerHashes(["a.md"])).toEqual(new Map([["a.md", "server"]]));
    store.set("a.md", "new");
    expect(await store.getServerHashes(["a.md"])).toEqual(new Map([["a.md", "new"]]));
  });

  it("getServerHashes() falls back to the merge base when no separate server hash was recorded", async () => {
    store.set("b.md", "base");
    expect(await store.getServerHashes(["b.md", "none.md"])).toEqual(new Map([["b.md", "base"]]));
  });

  it("is scoped to one vault -- IndexedDB is shared by every vault open on the device", async () => {
    store.set("same.md", "from-A");
    await store.get("same.md");
    const other = new LastSyncedHashStore();
    await other.init("vaultB");
    expect(await other.get("same.md")).toBeNull();
    other.close();
  });

  it("getMany() returns merge bases only (not a server-only record)", async () => {
    store.set("a.md", "base");
    store.setServerHash("b.md", "server");
    await store.get("a.md");
    expect(await store.getMany(["a.md", "b.md"])).toEqual(new Map([["a.md", "base"]]));
  });

  it("importLegacy() copies this vault's entries from the old shared DB, never overwriting newer ones", async () => {
    indexedDB.deleteDatabase("pumice-last-synced-hash");
    const legacy = new LastSyncedHashStore();
    await legacy.init(); // the old, unscoped name
    legacy.set("mine.md", "old-mine");
    legacy.set("kept.md", "old-kept");
    legacy.set("other-vault.md", "theirs");
    await legacy.get("mine.md");
    legacy.close();
    store.set("kept.md", "newer");
    await store.get("kept.md");

    const copied = await store.importLegacy("pumice-last-synced-hash", (p) => p !== "other-vault.md");

    expect(copied).toBe(1);
    expect(await store.get("mine.md")).toBe("old-mine");
    expect(await store.get("kept.md")).toBe("newer");
    expect(await store.get("other-vault.md")).toBeNull();
  });

  it("importLegacy() is a no-op (and creates nothing) when there is no old DB", async () => {
    indexedDB.deleteDatabase("pumice-never-existed");
    expect(await store.importLegacy("pumice-never-existed", () => true)).toBe(0);
    const names = (await indexedDB.databases()).map((d) => d.name);
    expect(names).not.toContain("pumice-never-existed");
  });

  it("importLegacy() reports -1 (not 0) when this store couldn't be opened -- nothing was tried", async () => {
    const closed = new LastSyncedHashStore(); // never init()ed
    expect(await closed.importLegacy("pumice-last-synced-hash", () => true)).toBe(-1);
  });

  it("deletePrefix() also removes keys that continue past a \\uffff character", async () => {
    store.set("X/\uffff\uffffodd.md", "h");
    store.set("Y.md", "h");
    store.deletePrefix("X/");
    expect(await store.get("X/\uffff\uffffodd.md")).toBeNull();
    expect(await store.get("Y.md")).toBe("h");
  });

  it("stamps each record with the key fingerprint it was written under", async () => {
    store.keyFingerprint = "k1";
    store.set("a.md", "h");
    store.setServerHash("a.md", "s");
    store.keyFingerprint = "k2";
    store.setMany([["b.md", "hb"]]);
    expect(await store.getEntry("a.md")).toMatchObject({ hash: "h", fp: "k1", serverHash: "s", serverFp: "k1" });
    expect(await store.getEntry("b.md")).toMatchObject({ hash: "hb", fp: "k2" });
    expect(await store.getEntry("none.md")).toBeNull();
  });

  it("importLegacy() tells a missing old database (0) from one it couldn't read (-2, try again)", async () => {
    expect(await store.importLegacy("never-existed-db", () => true)).toBe(0);
    const realOpen = indexedDB.open.bind(indexedDB);
    (indexedDB as unknown as { open: unknown }).open = () => {
      throw new Error("transient");
    };
    try {
      expect(await store.importLegacy("pumice-last-synced-hash", () => true)).toBe(-2);
    } finally {
      (indexedDB as unknown as { open: unknown }).open = realOpen;
    }
  });

  it("importLegacy() always settles: a failure while reading the old store, or while copying, is -2 (never 'done', never hanging)", async () => {
    const legacy = new LastSyncedHashStore();
    await legacy.init("legacy-src-probe");
    legacy.set("a.md", "h");
    await legacy.get("a.md");
    const settle = (p: Promise<number>) => Promise.race([p, new Promise<string>((r) => setTimeout(() => r("hung"), 500))]);

    const realCursor = IDBObjectStore.prototype.openCursor;
    IDBObjectStore.prototype.openCursor = function () {
      throw new Error("cursor failed");
    };
    try {
      expect(await settle(store.importLegacy("pumice-last-synced-hash-legacy-src-probe", () => true))).toBe(-2);
    } finally {
      IDBObjectStore.prototype.openCursor = realCursor;
    }

    // ... and a cursor request that fails later (its onerror), not by throwing.
    IDBObjectStore.prototype.openCursor = function () {
      const r: { onerror?: () => void; onsuccess?: () => void } = {};
      setTimeout(() => r.onerror?.(), 0);
      return r as unknown as IDBRequest<IDBCursorWithValue | null>;
    };
    try {
      expect(await settle(store.importLegacy("pumice-last-synced-hash-legacy-src-probe", () => true))).toBe(-2);
    } finally {
      IDBObjectStore.prototype.openCursor = realCursor;
    }

    const db = (store as unknown as { db: IDBDatabase }).db;
    const realTx = db.transaction.bind(db);
    (db as unknown as { transaction: unknown }).transaction = () => {
      throw new Error("closed meanwhile");
    };
    try {
      expect(await settle(store.importLegacy("pumice-last-synced-hash-legacy-src-probe", () => true))).toBe(-2);
    } finally {
      (db as unknown as { transaction: unknown }).transaction = realTx;
    }
  });

  it("getServerHashes() leaves out hashes written under another key (a record from before the key mattered counts as current)", async () => {
    store.keyFingerprint = "old";
    store.set("a.md", "a-old");
    store.set("b.md", "b-old");
    store.setServerHash("b.md", "b-server-old");
    store.keyFingerprint = "";
    store.set("c.md", "c-now");
    await store.get("c.md");
    store.keyFingerprint = "new";
    store.setServerHash("c.md", "c-server-new");
    await store.get("c.md");
    const got = await store.getServerHashes(["a.md", "b.md", "c.md"]);
    expect(got.has("a.md")).toBe(false);
    expect(got.has("b.md")).toBe(false);
    expect(got.get("c.md")).toBe("c-server-new");
  });

  it("deletePrefix() removes every path under a folder, and nothing else", async () => {
    store.set("X/a.md", "1");
    store.set("X/sub/b.md", "2");
    store.set("X2/c.md", "3");
    store.set("X.md", "4");
    store.deletePrefix("X/");
    expect(await store.get("X/a.md")).toBeNull();
    expect(await store.get("X/sub/b.md")).toBeNull();
    expect(await store.get("X2/c.md")).toBe("3");
    expect(await store.get("X.md")).toBe("4");
  });
});

describe("prefixRange", () => {
  it("covers exactly the keys starting with the prefix, also when it ends in \\uffff", () => {
    const r = prefixRange("a\uffff")!;
    expect(r.includes("a\uffff")).toBe(true);
    expect(r.includes("a\uffff\uffffz")).toBe(true);
    expect(r.includes("b")).toBe(false);
    expect(r.includes("a")).toBe(false);
    const all = prefixRange("\uffff")!;
    expect(all.includes("\uffffx")).toBe(true);
  });

  it("is null for an empty prefix (callers never mean \"everything\")", () => {
    expect(prefixRange("")).toBeNull();
  });
});
