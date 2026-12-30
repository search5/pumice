import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { SyncClient } from "../src/syncClient";
import { getDefaultSettings, type ConflictResolution } from "../src/settings";
import type { DownloadedFileWire, SyncTransport } from "../src/syncTransport";
import { fakeFileManager, fakeTransport, fakeVault, sha256, type FakeVault, fakeHashCache } from "./syncClientTestUtils";

// docs/specs/download-identical-no-conflict.md: a downloaded file whose local copy is byte-identical,
// or was never touched since the last sync, must not produce a ".sync-conflict" copy.

const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;
const dec = (b: ArrayBuffer): string => new TextDecoder("utf-8").decode(b);
const bytes = (...n: number[]): ArrayBuffer => new Uint8Array(n).buffer;
const CONFLICT_RE = /\.sync-conflict-/;

type Store = { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; setServerHash: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };

function makeStore(lastSynced: string | null): Store {
  return { get: vi.fn(async () => lastSynced), set: vi.fn(), setServerHash: vi.fn(), delete: vi.fn() };
}

function makeDownloadClient(
  transport: SyncTransport,
  vault: FakeVault,
  opts: { conflictResolution?: ConflictResolution; store?: Store; hashCache?: HashCacheFake; e2ee?: string } = {}
): SyncClient {
  const settings = {
    ...getDefaultSettings(vault.configDir),
    e2eePassword: opts.e2ee ?? "",
    enableE2EE: !!opts.e2ee,
    ...(opts.conflictResolution ? { conflictResolution: opts.conflictResolution } : {}),
  };
  return new SyncClient(
    transport,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vault as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fakeFileManager() as any,
    "/plugins/pumice",
    "test-token",
    settings,
    {},
    async () => {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    opts.hashCache as any,
    undefined,
    undefined,
    undefined,
    undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    opts.store as any
  );
}

function download(content: ArrayBuffer, contentHash: string, mtimeMs: number, extra: Partial<SyncTransport> = {}): { transport: SyncTransport; accepted: () => boolean | undefined } {
  let accepted: boolean | undefined;
  const transport = fakeTransport({
    downloadBatch: vi.fn(async (_v: string, paths: string[], onFile: (f: DownloadedFileWire) => Promise<boolean>) => {
      accepted = await onFile({ path: paths[0], mtimeMs, data: content, contentHash });
      return { downloadedCount: accepted ? 1 : 0, failedPaths: accepted ? [] : [paths[0]] };
    }),
    ...extra,
  });
  return { transport, accepted: () => accepted };
}

// mtime defaults to "same as the server's" so a rewrite only happens where a test asks for it
function existing(path: string, localData: ArrayBuffer, mtime = 1_000_000): FakeVault & { file: TFile } {
  const file = new TFile();
  file.path = path;
  file.stat = { mtime, size: localData.byteLength, ctime: 0 };
  const vault = fakeVault();
  vault.getAbstractFileByPath.mockImplementation((p: string) => (p === path ? file : null));
  vault.readBinary.mockResolvedValue(localData);
  return Object.assign(vault, { file });
}

type HashCacheFake = ReturnType<typeof fakeHashCache>;

const apply = (client: SyncClient, path: string, data: ArrayBuffer, hash: string, mtime: number) =>
  client.applyPushedFileChange({ path, modified_at_ms: mtime, size_bytes: data.byteLength, content_hash: hash, is_deleted: false });

describe("downloadFileBatch -- local copy identical to the download", () => {
  const cases: Array<[string, ArrayBuffer]> = [
    ["image.png", bytes(137, 80, 78, 71, 0, 1, 2)],
    ["doc.pdf", enc("%PDF-1.7 fake")],
    ["notes.txt", enc("plain text")],
    ["Makefile", enc("all:\n\techo hi")],
  ];
  for (const resolution of ["server-wins", "client-wins"] as ConflictResolution[]) {
    for (const [path, data] of cases) {
      it(`makes no conflict copy and rewrites nothing for ${path} (${resolution})`, async () => {
        const hash = await sha256(data);
        const vault = existing(path, data);
        const store = makeStore(null); // first sync: nothing recorded -- identical content is enough
        const hashCache = fakeHashCache();
        const { transport, accepted } = download(data, hash, 777);
        const client = makeDownloadClient(transport, vault, { conflictResolution: resolution, store, hashCache });

        await apply(client, path, data, hash, 777);

        expect(accepted()).toBe(true);
        expect(vault.createBinary).not.toHaveBeenCalled();
        expect(vault.modifyBinary).not.toHaveBeenCalled();
        expect(client.adoptedServerPaths.has(path)).toBe(false); // nothing was written
        expect(store.set).toHaveBeenCalledWith(path, hash, 777);
        expect(hashCache.set).toHaveBeenCalledTimes(1);
        expect((hashCache.set.mock.calls[0] as unknown[])[1]).toBe(hash);
      });
    }
  }

  it("leaves a deletion the user made before the download alone: nothing is recorded as synced", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const vault = existing("a.bin", data);
    const store = makeStore(null);
    const { transport } = download(data, hash, 1);
    const client = makeDownloadClient(transport, vault, { store });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).deletedFiles["a.bin"] = 9;
    await apply(client, "a.bin", data, hash, 1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).deletedFiles["a.bin"]).toBe(9);
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it("leaves a deletion the user makes while the copy is being compared alone", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const vault = existing("b.bin", data, 100); // older mtime: would be rewritten if the delete were missed
    const store = makeStore(null);
    const { transport } = download(data, hash, 5000);
    const hashCache = fakeHashCache();
    hashCache.peek.mockImplementation(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (client as any).deletedFiles["b.bin"] = 9; // the user deletes it right now
      return { mtime: 100, size: data.byteLength, hash };
    });
    const client = makeDownloadClient(transport, vault, { store, hashCache });
    await apply(client, "b.bin", data, hash, 5000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).deletedFiles["b.bin"]).toBe(9);
    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it("does not ask for history or merge when a text file is identical", async () => {
    const data = enc("same text");
    const hash = await sha256(data);
    const vault = existing("same.md", data);
    const { transport } = download(data, hash, 5);
    const client = makeDownloadClient(transport, vault, { store: makeStore(hash) });
    await apply(client, "same.md", data, hash, 5);
    expect(transport.getHistory).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).not.toHaveBeenCalled();
  });
});

describe("downloadFileBatch -- local copy untouched since the last sync", () => {
  it("overwrites a non-text file with the new remote version, without a conflict copy", async () => {
    const oldData = bytes(1, 1, 1);
    const newData = bytes(2, 2, 2);
    const oldHash = await sha256(oldData);
    const newHash = await sha256(newData);
    for (const resolution of ["server-wins", "client-wins"] as ConflictResolution[]) {
      const vault = existing("photo.png", oldData);
      const store = makeStore(oldHash);
      const { transport, accepted } = download(newData, newHash, 900);
      const client = makeDownloadClient(transport, vault, { conflictResolution: resolution, store });
      await apply(client, "photo.png", newData, newHash, 900);

      expect(accepted()).toBe(true);
      expect(vault.createBinary).not.toHaveBeenCalled();
      expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
      expect(Array.from(new Uint8Array(vault.modifyBinary.mock.calls[0][1] as ArrayBuffer))).toEqual([2, 2, 2]);
      expect(store.set).toHaveBeenCalledWith("photo.png", newHash, 900);
    }
  });

  it("overwrites an untouched text file without fetching history", async () => {
    const oldData = enc("old");
    const newData = enc("new");
    const oldHash = await sha256(oldData);
    const newHash = await sha256(newData);
    const vault = existing("t.md", oldData);
    const { transport } = download(newData, newHash, 3);
    const client = makeDownloadClient(transport, vault, { store: makeStore(oldHash) });
    await apply(client, "t.md", newData, newHash, 3);
    expect(transport.getHistory).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
  });

  it("holds under E2EE, where the record is a ciphertext hash and the local file is plaintext", async () => {
    const password = "correct horse";
    const probe = makeDownloadClient(fakeTransport(), fakeVault(), { e2ee: password });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wire = (plain: ArrayBuffer, path: string) => (probe as any).getFileMetadataFromBuffer(plain, path) as Promise<{ hash: string; buffer: ArrayBuffer }>;
    const oldPlain = bytes(5, 5, 5);
    const newPlain = bytes(6, 6, 6);
    const oldWire = await wire(oldPlain, "scan.pdf");
    const newWire = await wire(newPlain, "scan.pdf");

    const vault = existing("scan.pdf", oldPlain);
    const store = makeStore(oldWire.hash);
    const { transport, accepted } = download(newWire.buffer, newWire.hash, 50);
    const client = makeDownloadClient(transport, vault, { store, e2ee: password });
    await apply(client, "scan.pdf", newWire.buffer, newWire.hash, 50);

    expect(accepted()).toBe(true);
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(new Uint8Array(vault.modifyBinary.mock.calls[0][1] as ArrayBuffer))).toEqual([6, 6, 6]);
    expect(store.set).toHaveBeenCalledWith("scan.pdf", newWire.hash, 50);
  });

  it("an identical local copy under E2EE is recognised by its plaintext", async () => {
    const password = "correct horse";
    const probe = makeDownloadClient(fakeTransport(), fakeVault(), { e2ee: password });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wire = await (probe as any).getFileMetadataFromBuffer(bytes(9, 9), "x.png") as { hash: string; buffer: ArrayBuffer };
    const vault = existing("x.png", bytes(9, 9));
    const { transport } = download(wire.buffer, wire.hash, 8);
    const store = makeStore(null);
    const client = makeDownloadClient(transport, vault, { store, e2ee: password });
    await apply(client, "x.png", wire.buffer, wire.hash, 8);
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(store.set).toHaveBeenCalledWith("x.png", wire.hash, 8);
  });
});

describe("downloadFileBatch -- identical content with an older local mtime", () => {
  it("rewrites the same bytes with the server's mtime, without a conflict copy", async () => {
    const data = bytes(4, 4, 4);
    const hash = await sha256(data);
    const vault = existing("old.png", data, 100);
    const store = makeStore(null);
    const { transport, accepted } = download(data, hash, 5000);
    const client = makeDownloadClient(transport, vault, { store });
    await apply(client, "old.png", data, hash, 5000);

    expect(accepted()).toBe(true);
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
    const [, written, options] = vault.modifyBinary.mock.calls[0] as [unknown, ArrayBuffer, { mtime: number }];
    expect(Array.from(new Uint8Array(written))).toEqual([4, 4, 4]);
    expect(options).toEqual({ mtime: 5000 });
    expect(client.adoptedServerPaths.has("old.png")).toBe(true); // the server's mtime was written
    expect(store.set).toHaveBeenCalledWith("old.png", hash, 5000);
  });

  it("does not rewrite when the local mtime is the same or newer", async () => {
    const data = bytes(4, 4, 4);
    const hash = await sha256(data);
    for (const localMtime of [5000, 9000]) {
      const vault = existing("same.png", data, localMtime);
      const { transport } = download(data, hash, 5000);
      const client = makeDownloadClient(transport, vault, { store: makeStore(null) });
      await apply(client, "same.png", data, hash, 5000);
      expect(vault.modifyBinary).not.toHaveBeenCalled();
      expect(client.adoptedServerPaths.has("same.png")).toBe(false);
    }
  });
});

describe("downloadFileBatch -- no needless hashing of big local files", () => {
  it("does not hash a local file whose size differs when nothing was recorded as synced", async () => {
    const local = bytes(1, 2, 3, 4, 5);
    const remote = bytes(9);
    const vault = existing("big.sqlite", local);
    const hashCache = fakeHashCache();
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(null), hashCache });
    await apply(client, "big.sqlite", remote, await sha256(remote), 40);
    expect(hashCache.peek).not.toHaveBeenCalled();
    expect(vault.createBinary).toHaveBeenCalledTimes(1); // still a conflict: one copy
  });

  it("takes the local hash from the hash cache instead of reading the file", async () => {
    const local = bytes(1, 2, 3, 4, 5);
    const remote = bytes(9);
    const localHash = await sha256(local);
    const vault = existing("big.sqlite", local);
    const hashCache = fakeHashCache();
    hashCache.peek.mockResolvedValue({ mtime: 1_000_000, size: local.byteLength, hash: localHash });
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { store: makeStore(localHash), hashCache });
    await apply(client, "big.sqlite", remote, await sha256(remote), 40);
    expect(vault.readBinary).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
  });

  it("under E2EE takes the ciphertext hash from the cache: no read, no encryption", async () => {
    const password = "correct horse";
    const probe = makeDownloadClient(fakeTransport(), fakeVault(), { e2ee: password });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wire = (plain: ArrayBuffer) => (probe as any).getFileMetadataFromBuffer(plain, "s.pdf") as Promise<{ hash: string; buffer: ArrayBuffer; size: number }>;
    const oldPlain = bytes(5, 5, 5, 5);
    const newPlain = bytes(6);
    const oldWire = await wire(oldPlain);
    const newWire = await wire(newPlain);
    const vault = existing("s.pdf", oldPlain);
    const hashCache = fakeHashCache();
    hashCache.peek.mockResolvedValue({
      mtime: 1_000_000, size: oldPlain.byteLength, hash: "p", wireHash: oldWire.hash, wireSize: oldWire.size,
      keyFingerprint: await sha256(new TextEncoder().encode(password).buffer),
    });
    const { transport } = download(newWire.buffer, newWire.hash, 50);
    const client = makeDownloadClient(transport, vault, { store: makeStore(oldWire.hash), hashCache, e2ee: password });
    await apply(client, "s.pdf", newWire.buffer, newWire.hash, 50);
    expect(hashCache.peek).toHaveBeenCalled();
    expect(vault.readBinary).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
  });
});

describe("downloadFileBatch -- the user saves while the check runs", () => {
  it("does not overwrite a file edited after it was judged untouched: the edit is kept as a copy", async () => {
    const synced = bytes(1, 1, 1);
    const edited = bytes(7, 7, 7, 7);
    const remote = bytes(2, 2);
    const syncedHash = await sha256(synced);
    const vault = existing("p.png", synced);
    const hashCache = fakeHashCache();
    // the user's save lands right after the local hash was taken, before the overwrite
    hashCache.peek.mockImplementation(async () => {
      const entry = { mtime: 1_000_000, size: synced.byteLength, hash: syncedHash };
      vault.file.stat = { mtime: 2_000_000, size: edited.byteLength, ctime: 0 };
      vault.readBinary.mockResolvedValue(edited);
      return entry;
    });
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(syncedHash), hashCache });
    await apply(client, "p.png", remote, await sha256(remote), 40);

    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    const [copyPath, copyData] = vault.createBinary.mock.calls[0] as [string, ArrayBuffer];
    expect(copyPath).toMatch(CONFLICT_RE);
    expect(Array.from(new Uint8Array(copyData))).toEqual([7, 7, 7, 7]);
  });

  it("does not rewrite an identical-judged file that changed meanwhile: the new content is kept as a copy", async () => {
    const data = bytes(4, 4, 4);
    const edited = bytes(8, 8, 8, 8, 8);
    const hash = await sha256(data);
    const vault = existing("e.png", data, 100);
    const hashCache = fakeHashCache();
    hashCache.peek.mockImplementation(async () => {
      const entry = { mtime: 100, size: data.byteLength, hash };
      vault.file.stat = { mtime: 3_000_000, size: edited.byteLength, ctime: 0 };
      vault.readBinary.mockResolvedValue(edited);
      return entry;
    });
    const { transport } = download(data, hash, 5000);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(null), hashCache });
    await apply(client, "e.png", data, hash, 5000);
    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(new Uint8Array(vault.createBinary.mock.calls[0][1] as ArrayBuffer))).toEqual([8, 8, 8, 8, 8]);
  });
});

describe("downloadFileBatch -- the file changed on disk behind Obsidian's index", () => {
  it("does not trust a cached hash when the disk's stat differs from the index's", async () => {
    const synced = bytes(1, 1, 1);
    const external = bytes(5, 5, 5); // same size, rewritten by another program
    const remote = bytes(2, 2);
    const syncedHash = await sha256(synced);
    const vault = existing("x.png", synced, 100);
    vault.adapter.stat.mockResolvedValue({ mtime: 999, size: 3 }); // the disk says: newer than the index
    vault.readBinary.mockResolvedValue(external);
    const hashCache = fakeHashCache();
    hashCache.peek.mockResolvedValue({ mtime: 100, size: 3, hash: syncedHash }); // the stale entry still says "untouched"
    const { transport } = download(remote, await sha256(remote), 5000);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(syncedHash), hashCache });
    await apply(client, "x.png", remote, await sha256(remote), 5000);

    expect(hashCache.peek).not.toHaveBeenCalled();
    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(new Uint8Array(vault.createBinary.mock.calls[0][1] as ArrayBuffer))).toEqual([5, 5, 5]);
  });

  it("uses the cache when the disk's stat agrees with the index's", async () => {
    const synced = bytes(1, 1, 1);
    const remote = bytes(2, 2);
    const syncedHash = await sha256(synced);
    const vault = existing("y.png", synced, 100);
    vault.adapter.stat.mockResolvedValue({ mtime: 100, size: 3 });
    const hashCache = fakeHashCache();
    hashCache.peek.mockResolvedValue({ mtime: 100, size: 3, hash: syncedHash });
    const { transport } = download(remote, await sha256(remote), 5000);
    const client = makeDownloadClient(transport, vault, { store: makeStore(syncedHash), hashCache });
    await apply(client, "y.png", remote, await sha256(remote), 5000);
    expect(hashCache.peek).toHaveBeenCalled();
    expect(vault.readBinary).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});

describe("downloadFileBatch -- a comparison that cannot be made keeps the local file", () => {
  it("neither overwrites nor copies a file it cannot read, and counts it as failed so it is shown and retried", async () => {
    const remote = bytes(2, 2);
    const vault = existing("z.png", bytes(1, 1, 1));
    vault.readBinary.mockRejectedValue(new Error("read failed"));
    const { transport, accepted } = download(remote, await sha256(remote), 5000);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore("recorded-hash") });
    await apply(client, "z.png", remote, await sha256(remote), 5000);
    expect(accepted()).toBe(false);
    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).downloadFailureReasons.get("z.png")).toContain("read failed");
  });
});

describe("downloadFileBatch -- other review cases", () => {
  it("clears the tombstone this Delta sent when the copy is identical", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const vault = existing("t.bin", data);
    const { transport } = download(data, hash, 1);
    const client = makeDownloadClient(transport, vault, { store: makeStore(null) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = client as any;
    c.sentTombstones.set("t.bin", 5);
    c.deletedFiles["t.bin"] = 5;
    await c.downloadFileBatch(["t.bin"], "v", { done: 0, total: 1 });
    expect(c.deletedFiles["t.bin"]).toBeUndefined();
  });

  it("falls back to the index's stat when the adapter's stat throws", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const vault = existing("s.bin", data);
    vault.adapter.stat.mockRejectedValue(new Error("no stat"));
    const store = makeStore(null);
    const { transport } = download(data, hash, 1);
    await apply(makeDownloadClient(transport, vault, { store }), "s.bin", data, hash, 1);
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(store.set).toHaveBeenCalledWith("s.bin", hash, 1);
  });

  it("does not encrypt an identical file under E2EE just to compare it", async () => {
    const password = "correct horse";
    const probe = makeDownloadClient(fakeTransport(), fakeVault(), { e2ee: password });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wire = await (probe as any).getFileMetadataFromBuffer(bytes(3, 3), "i.png") as { hash: string; buffer: ArrayBuffer };
    const vault = existing("i.png", bytes(3, 3));
    const { transport } = download(wire.buffer, wire.hash, 8);
    const client = makeDownloadClient(transport, vault, { store: makeStore(null), e2ee: password });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const spy = vi.spyOn(client as any, "getFileMetadataFromBuffer");
    await apply(client, "i.png", wire.buffer, wire.hash, 8);
    expect(spy).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
  });

  it("does not record a hash under a stale index stat when the copy is identical", async () => {
    const data = bytes(4, 4, 4);
    const hash = await sha256(data);
    const vault = existing("k.png", data, 100);
    vault.adapter.stat.mockResolvedValue({ mtime: 900, size: 3 }); // the disk is newer than the index
    const hashCache = fakeHashCache();
    const { transport } = download(data, hash, 900);
    await apply(makeDownloadClient(transport, vault, { store: makeStore(null), hashCache }), "k.png", data, hash, 900);
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(hashCache.set).not.toHaveBeenCalled();
  });

  it("trusts the cache when the disk's mtime differs from the index's only by a fraction of a millisecond", async () => {
    const synced = bytes(1, 1, 1);
    const remote = bytes(2, 2);
    const syncedHash = await sha256(synced);
    const vault = existing("f.png", synced, 1700000000123);
    vault.adapter.stat.mockResolvedValue({ mtime: 1700000000123.4567, size: 3 });
    const hashCache = fakeHashCache();
    hashCache.peek.mockResolvedValue({ mtime: 1700000000123, size: 3, hash: syncedHash });
    const { transport } = download(remote, await sha256(remote), 1700000009999);
    await apply(makeDownloadClient(transport, vault, { store: makeStore(syncedHash), hashCache }), "f.png", remote, await sha256(remote), 1700000009999);
    expect(hashCache.peek).toHaveBeenCalled();
    expect(vault.readBinary).not.toHaveBeenCalled();
  });
});

describe("downloadFileBatch -- third review cases", () => {
  // A vault whose modifyBinary updates the file's stat the way Obsidian does
  function realisticStat(vault: FakeVault & { file: TFile }): void {
    vault.modifyBinary.mockImplementation(async (_f: unknown, data: ArrayBuffer, options?: { mtime?: number }) => {
      vault.file.stat = { mtime: options?.mtime ?? vault.file.stat.mtime, size: data.byteLength, ctime: 0 };
    });
  }

  it("records the hash cache after an identical rewrite (the index now holds the server's mtime)", async () => {
    const data = bytes(4, 4, 4);
    const hash = await sha256(data);
    const vault = existing("old.png", data, 100);
    realisticStat(vault);
    const hashCache = fakeHashCache();
    const { transport } = download(data, hash, 5000);
    await apply(makeDownloadClient(transport, vault, { store: makeStore(null), hashCache }), "old.png", data, hash, 5000);
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
    expect(hashCache.set).toHaveBeenCalledTimes(1);
  });

  it("under E2EE the rewrite also records the wire hash and key fingerprint", async () => {
    const password = "correct horse";
    const probe = makeDownloadClient(fakeTransport(), fakeVault(), { e2ee: password });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wire = await (probe as any).getFileMetadataFromBuffer(bytes(3, 3), "w.png") as { hash: string; buffer: ArrayBuffer };
    const vault = existing("w.png", bytes(3, 3), 100);
    realisticStat(vault);
    const hashCache = fakeHashCache();
    const { transport } = download(wire.buffer, wire.hash, 5000);
    await apply(makeDownloadClient(transport, vault, { store: makeStore(null), hashCache, e2ee: password }), "w.png", wire.buffer, wire.hash, 5000);
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
    expect(hashCache.set).toHaveBeenCalledTimes(1);
    const arg = (hashCache.set.mock.calls[0] as unknown[])[2] as { hash: string; size: number; keyFingerprint: string };
    expect(arg.hash).toBe(wire.hash);
    expect(arg.keyFingerprint).toBe(await sha256(new TextEncoder().encode(password).buffer));
  });

  it("reports why a file could not be compared, once, to the diagnostics log", async () => {
    const remote = bytes(2, 2);
    const vault = existing("log.png", bytes(1, 1, 1));
    vault.readBinary.mockRejectedValue(new Error("read failed"));
    const { transport } = download(remote, await sha256(remote), 5000);
    const client = makeDownloadClient(transport, vault, { store: makeStore("recorded-hash") });
    const onLog = vi.fn();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).onLog = onLog;
    await apply(client, "log.png", remote, await sha256(remote), 5000);
    await apply(client, "log.png", remote, await sha256(remote), 5000);
    const lines = onLog.mock.calls.filter((c) => String(c[1]).includes("log.png"));
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toBe("warn");
    expect(String(lines[0][1])).toContain("read failed");
  });

  it("keeps the server's version as a copy when the user deletes the file while it is being compared", async () => {
    const remote = bytes(2, 2);
    const vault = existing("gone.png", bytes(1, 1, 1));
    const { transport } = download(remote, await sha256(remote), 5000);
    const client = makeDownloadClient(transport, vault, { store: makeStore("recorded-hash") });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = client as any;
    c.inFullSync = true; // the copy is made during a full sync; a pushed change leaves it to the next one
    vault.readBinary.mockImplementation(async () => {
      c.deletedFiles["gone.png"] = 9; // deleted right now
      throw new Error("not found");
    });
    await c.downloadFileBatch(["gone.png"], "v", { done: 0, total: 1 });
    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(new Uint8Array(vault.createBinary.mock.calls[0][1] as ArrayBuffer))).toEqual([2, 2]);
    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(c.deletedFiles["gone.png"]).toBe(9); // the user's deletion stands
    expect(c.downloadFailureReasons.has("gone.png")).toBe(false); // handled, so not reported as a failure
  });

  it("does not fail the download when even the index has no stat for an adapter-only path", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const path = ".obsidian/snippets/x.css";
    const vault = fakeVault(); // not a TFile: reached through the adapter only
    vault.adapter.exists.mockResolvedValue(true);
    vault.adapter.stat.mockRejectedValue(new Error("EACCES"));
    vault.adapter.readBinary.mockResolvedValue(data);
    const { transport, accepted } = download(data, hash, 5);
    await apply(makeDownloadClient(transport, vault, { store: makeStore(null) }), path, data, hash, 5);
    expect(accepted()).toBe(true);
    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});

describe("downloadFileBatch -- fourth review cases", () => {
  it("does not count a file that was left as it is (identical) as downloaded", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const vault = existing("same.png", data);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "same.png", modified_at_ms: 5, size_bytes: 3, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v: string, paths: string[], onFile: (f: DownloadedFileWire) => Promise<boolean>) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 5, data, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
      }),
    });
    const result = await makeDownloadClient(transport, vault, { store: makeStore(null) }).sync();
    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(result.downloaded).toBe(0);
    expect(result.failed).toBe(0);
  });

  it("treats a file that vanished during the comparison as changed, not as unchanged", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const path = ".obsidian/snippets/gone.css"; // adapter only
    const vault = fakeVault();
    vault.adapter.exists.mockResolvedValue(true);
    vault.adapter.readBinary.mockResolvedValue(data);
    vault.adapter.stat.mockResolvedValueOnce({ mtime: 10, size: 3 }).mockResolvedValue(null); // newer than the server: no rewrite
    const store = makeStore(null);
    const { transport } = download(data, hash, 5);
    await apply(makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store }), path, data, hash, 5);
    // not taken as "identical and in sync": the file is dealt with as a conflict (a copy, then the server's version)
    expect(vault.createBinary).toHaveBeenCalled();
  });

  it("server-wins keeps the local file when its conflict copy cannot be written", async () => {
    const local = bytes(7, 7, 7);
    const remote = bytes(2, 2);
    const vault = existing("full.png", local);
    vault.createBinary.mockRejectedValue(new Error("disk full"));
    vault.adapter.writeBinary.mockRejectedValue(new Error("disk full"));
    const { transport, accepted } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(await sha256(bytes(1))) });
    await apply(client, "full.png", remote, await sha256(remote), 40);
    expect(accepted()).toBe(true); // not a failure to retry at once (same error), as with client-wins
    expect(vault.modifyBinary).not.toHaveBeenCalled(); // the local edits are not overwritten without a copy
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).cursorBlockers.has("full.png")).toBe(true); // the cursor stays put
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).downloadFailureReasons.get("full.png")).toContain("disk full"); // and the reason is logged
    expect(client.skippedDownloadCount).toBe(1); // so it is not counted as downloaded, and a pushed change gets a full sync soon
  });
});

describe("downloadFileBatch -- fifth review cases", () => {
  it("a pushed change that is held back (cannot be compared) is left to a full sync soon, not dropped", async () => {
    const remote = bytes(2, 2);
    const vault = existing("busy.xlsx", bytes(1, 1, 1));
    vault.readBinary.mockRejectedValue(new Error("EBUSY"));
    const { transport } = download(remote, await sha256(remote), 5000);
    const client = makeDownloadClient(transport, vault, { store: makeStore("recorded-hash") });
    await apply(client, "busy.xlsx", remote, await sha256(remote), 5000);
    expect(client.skippedDownloadCount).toBeGreaterThan(0); // main.ts then schedules the deferred sync
    expect(vault.modifyBinary).not.toHaveBeenCalled();
  });

  it("a pushed change whose conflict copy cannot be written is left to a full sync soon, too", async () => {
    const remote = bytes(2, 2);
    const vault = existing("full2.png", bytes(7, 7, 7));
    vault.createBinary.mockRejectedValue(new Error("disk full"));
    vault.adapter.writeBinary.mockRejectedValue(new Error("disk full"));
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(await sha256(bytes(1))) });
    await apply(client, "full2.png", remote, await sha256(remote), 40);
    expect(client.skippedDownloadCount).toBeGreaterThan(0);
  });

  it("client-wins that cannot write the remote version's copy is logged and left to a full sync soon", async () => {
    const remote = bytes(2, 2);
    const vault = existing("cw.png", bytes(7, 7, 7));
    vault.createBinary.mockRejectedValue(new Error("disk full"));
    vault.adapter.writeBinary.mockRejectedValue(new Error("disk full"));
    const { transport, accepted } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "client-wins", store: makeStore(await sha256(bytes(1))) });
    await apply(client, "cw.png", remote, await sha256(remote), 40);
    expect(accepted()).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((client as any).downloadFailureReasons.get("cw.png")).toContain("disk full");
    expect(client.skippedDownloadCount).toBe(1);
  });

  it("counts an identical file that was rewritten (new mtime) as downloaded", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const vault = existing("old.png", data, 100);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "old.png", modified_at_ms: 5000, size_bytes: 3, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v: string, paths: string[], onFile: (f: DownloadedFileWire) => Promise<boolean>) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 5000, data, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
      }),
    });
    const result = await makeDownloadClient(transport, vault, { store: makeStore(null) }).sync();
    expect(vault.modifyBinary).toHaveBeenCalledTimes(1);
    expect(result.downloaded).toBe(1);
  });
});

describe("downloadFileBatch -- sixth review cases", () => {
  it("server-wins: a file deleted while its local copy is being saved still gets the server's version as a copy", async () => {
    const remote = bytes(2, 2);
    const vault = existing("del.png", bytes(7, 7, 7));
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(await sha256(bytes(1))) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = client as any;
    c.inFullSync = true;
    // the first read is the comparison; the one that fails is the backup's, after the user deleted the file
    let reads = 0;
    vault.readBinary.mockImplementation(async () => {
      if (++reads === 1) return bytes(7, 7, 7);
      c.deletedFiles["del.png"] = 9;
      throw new Error("ENOENT");
    });
    await c.downloadFileBatch(["del.png"], "v", { done: 0, total: 1 });
    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    expect(Array.from(new Uint8Array(vault.createBinary.mock.calls[0][1] as ArrayBuffer))).toEqual([2, 2]);
    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(c.downloadFailureReasons.has("del.png")).toBe(false);
  });

  it("does not mistake an identical file for changed when the two stats come from different sources", async () => {
    const data = bytes(1, 2, 3);
    const hash = await sha256(data);
    const vault = existing("frac.png", data, 1000);
    // first stat: the disk, with a fraction; the recheck: the adapter fails, the index's whole-ms value is used
    vault.adapter.stat.mockResolvedValueOnce({ mtime: 1000.4, size: 3 }).mockRejectedValue(new Error("transient"));
    const { transport } = download(data, hash, 1000);
    await apply(makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(null) }), "frac.png", data, hash, 1000);
    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});

describe("downloadFileBatch -- a real conflict still gets exactly one copy", () => {
  it("server-wins keeps the local version as a copy and adopts the remote one", async () => {
    const base = bytes(1);
    const local = bytes(2);
    const remote = bytes(3);
    const vault = existing("pic.png", local);
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(await sha256(base)) });
    await apply(client, "pic.png", remote, await sha256(remote), 40);

    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    const [copyPath, copyData] = vault.createBinary.mock.calls[0] as [string, ArrayBuffer];
    expect(copyPath).toMatch(CONFLICT_RE);
    expect(Array.from(new Uint8Array(copyData))).toEqual([2]);
    expect(Array.from(new Uint8Array(vault.modifyBinary.mock.calls[0][1] as ArrayBuffer))).toEqual([3]);
  });

  it("client-wins keeps the local file and saves the remote version as a copy", async () => {
    const base = bytes(1);
    const local = bytes(2);
    const remote = bytes(3);
    const vault = existing("pic.png", local);
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "client-wins", store: makeStore(await sha256(base)) });
    await apply(client, "pic.png", remote, await sha256(remote), 40);

    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    const [copyPath, copyData] = vault.createBinary.mock.calls[0] as [string, ArrayBuffer];
    expect(copyPath).toMatch(CONFLICT_RE);
    expect(Array.from(new Uint8Array(copyData))).toEqual([3]);
  });

  it("with no recorded last-synced hash and different content, it is a conflict as before", async () => {
    const local = enc("mine");
    const remote = enc("theirs");
    const vault = existing("n.txt", local);
    const { transport } = download(remote, await sha256(remote), 40);
    const client = makeDownloadClient(transport, vault, { conflictResolution: "server-wins", store: makeStore(null) });
    await apply(client, "n.txt", remote, await sha256(remote), 40);
    expect(vault.createBinary).toHaveBeenCalledTimes(1);
    expect(dec(vault.createBinary.mock.calls[0][1] as ArrayBuffer)).toBe("mine");
  });
});

describe("downloadFileBatch -- unchanged special cases", () => {
  it("still keeps a server-merged file's unsynced local edit", async () => {
    const path = ".obsidian/bookmarks.json";
    const local = enc('{"items":[1]}');
    const remote = enc('{"items":[2]}');
    const vault = existing(path, local);
    const { transport, accepted } = download(remote, await sha256(remote), 4);
    const client = makeDownloadClient(transport, vault, { store: makeStore(await sha256(enc('{"items":[]}'))) });
    await apply(client, path, remote, await sha256(remote), 4);
    expect(accepted()).toBe(true);
    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});
