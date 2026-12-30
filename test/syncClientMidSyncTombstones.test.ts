import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile, TFolder } from "obsidian";
import { SyncClient } from "../src/syncClient";
import { LastSyncedHashStore } from "../src/lastSyncedHashStore";
import { getDefaultSettings } from "../src/settings";
import { fakeFileManager, fakeTransport, fakeVault, sha256, type FakeVault, fakeHashCache } from "./syncClientTestUtils";

// Tombstones main.ts's vault "delete"/"rename" handlers add while a sync is already running (they
// write to the same deletedFiles object SyncClient holds), and the merge-base store around local
// deletions -- see the 3-1 snapshot tests in syncClientInternalSync.test.ts for the Delta side.

function hashStore() {
  // get and getMany share one lookup (a test overrides it via get.mockImplementation) without
  // getMany going through the get spy itself.
  let lookup = async (_p?: string): Promise<string | null> => null;
  const get = vi.fn((p?: string) => lookup(p));
  const origMockImpl = get.mockImplementation.bind(get);
  get.mockImplementation = ((fn: (p?: string) => Promise<string | null>) => {
    lookup = fn;
    return get;
  }) as typeof get.mockImplementation;
  void origMockImpl;
  return {
    get,
    getMany: vi.fn(async (paths: string[]) => {
      const out = new Map<string, string>();
      for (const p of paths) {
        const h = await lookup(p);
        if (h) out.set(p, h);
      }
      return out;
    }),
    getServerHashes: vi.fn(async (paths: string[]) => {
      const out = new Map<string, string>();
      for (const p of paths) {
        const h = await lookup(p);
        if (h) out.set(p, h);
      }
      return out;
    }),
    getEntry: vi.fn(async (p: string) => {
      const h = await lookup(p);
      return h ? { hash: h } : null;
    }),
    setServerHash: vi.fn(),
    setMany: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    deletePrefix: vi.fn(),
  };
}

function makeClient(
  transport: ReturnType<typeof fakeTransport>,
  vault: FakeVault,
  fileManager: ReturnType<typeof fakeFileManager>,
  deletedFiles: Record<string, number>,
  store: ReturnType<typeof hashStore>,
  updateDeletedFiles: () => Promise<void> = async () => {},
  opts: { hashCache?: unknown; ignorePatterns?: string; conflictResolution?: "server-wins" | "client-wins"; ownDataPath?: string; e2eePassword?: string; syncPlugins?: boolean; syncPluginData?: boolean } = {}
): SyncClient {
  return new SyncClient(
    transport,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vault as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fileManager as any,
    "/plugins/pumice",
    "test-token",
    {
      ...getDefaultSettings(vault.configDir),
      e2eePassword: opts.e2eePassword ?? "",
      ...(opts.e2eePassword ? { enableE2EE: true } : {}),
      ...(opts.syncPlugins ? { syncPlugins: true } : {}),
      ...(opts.syncPluginData ? { syncPluginData: true } : {}),
      ...(opts.ignorePatterns !== undefined ? { ignorePatterns: opts.ignorePatterns } : {}),
      ...(opts.conflictResolution ? { conflictResolution: opts.conflictResolution } : {}),
      ...(opts.ownDataPath ? { ownDataPath: opts.ownDataPath } : {}),
    },
    deletedFiles,
    updateDeletedFiles,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    opts.hashCache as any,
    undefined,
    undefined,
    undefined,
    undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store as any
  );
}

function makeFile(path: string, content: ArrayBuffer): TFile {
  const f = new TFile();
  f.path = path;
  f.stat = { mtime: 1, size: content.byteLength, ctime: 0 };
  return f;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "debug").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SyncClient upload ack -- tombstone added while the upload was in flight", () => {
  function setup(deletedFiles: Record<string, number>, midUpload: () => void) {
    const vault = fakeVault();
    const content = new TextEncoder().encode("a").buffer;
    const file = makeFile("A.md", content);
    vault.getFiles.mockReturnValue([file]);
    vault.readBinary.mockImplementation(async () => content);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "A.md" ? file : null));
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: ["A.md"], needDownload: [] })),
      uploadBatch: vi.fn(async (_vaultId, files, onAck) => {
        midUpload(); // user renames/deletes A.md while it uploads
        for (const f of files) onAck({ path: f.path, ok: true, error: "" });
      }),
    });
    const store = hashStore();
    return { client: makeClient(transport, vault, fakeFileManager(), deletedFiles, store), store };
  }

  it("keeps the new tombstone, and records the upload as its merge base (the server copy is this device's own)", async () => {
    const deletedFiles: Record<string, number> = {};
    const { client, store } = setup(deletedFiles, () => {
      deletedFiles["A.md"] = 999;
    });

    await client.sync();

    expect(deletedFiles["A.md"]).toBe(999);
    // The next Delta's tombstone carries this as base_hash, so the server deletes this very upload.
    expect(store.set).toHaveBeenCalledWith("A.md", expect.any(String), expect.anything()); // (+ the uploaded mtime)
  });

  it("still clears a tombstone that was sent with this Delta and is unchanged", async () => {
    // The re-created-after-delete case: the scan sent both the tombstone and the file.
    const deletedFiles: Record<string, number> = { "A.md": 500 };
    const { client, store } = setup(deletedFiles, () => {});
    // 3-1 would otherwise sweep it first (A.md isn't in needDownload) -- re-add it as unchanged.
    const sync = client.sync();
    await sync;

    expect(deletedFiles["A.md"]).toBeUndefined();
    expect(store.set).toHaveBeenCalledWith("A.md", expect.any(String), expect.anything()); // (+ the uploaded mtime)
  });
});

describe("SyncClient.applyServerDeletion -- merge base", () => {
  function setup(trash: () => Promise<void>, localFile: boolean) {
    const vault = fakeVault();
    const file = makeFile("gone.md", new ArrayBuffer(0));
    vault.getAbstractFileByPath.mockImplementation((p: string) => (localFile && p === "gone.md" ? file : null));
    const fileManager = fakeFileManager();
    fileManager.trashFile.mockImplementation(trash);
    const store = hashStore();
    return { client: makeClient(fakeTransport(), vault, fileManager, {}, store), store };
  }
  const deletion = { path: "gone.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true };

  it("drops the hash once the local copy was deleted", async () => {
    const { client, store } = setup(async () => {}, true);
    await client.applyPushedFileChange(deletion);
    expect(store.delete).toHaveBeenCalledWith("gone.md");
  });

  it("drops the hash when there was no local copy to delete", async () => {
    const { client, store } = setup(async () => {}, false);
    await client.applyPushedFileChange(deletion);
    expect(store.delete).toHaveBeenCalledWith("gone.md");
  });

  it("keeps the hash when deleting the local copy failed -- the file is still there", async () => {
    const { client, store } = setup(async () => {
      throw new Error("EBUSY");
    }, true);
    await client.applyPushedFileChange(deletion);
    expect(store.delete).not.toHaveBeenCalled();
  });
});

describe("SyncClient.deltaCompleted", () => {
  beforeEach(() => {
    // sync()'s own retry waits -- resolve them immediately.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
  });
  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = globalThis;
  });

  it("is set once the Delta was reconciled, even if sync() then throws on a later step", async () => {
    const transport = fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) });
    // Persisting the reconciled tombstones at the very end fails (e.g. a disk write error).
    const client = makeClient(transport, fakeVault(), fakeFileManager(), {}, hashStore(), async () => {
      throw new Error("write failed");
    });

    await expect(client.sync()).rejects.toThrow();
    expect(client.deltaCompleted).toBe(true);
  });

  it("stays false when the Delta itself never came back", async () => {
    const transport = fakeTransport({
      delta: vi.fn(async () => {
        throw new Error("offline");
      }),
    });
    const client = makeClient(transport, fakeVault(), fakeFileManager(), {}, hashStore());

    await expect(client.sync()).rejects.toThrow();
    expect(client.deltaCompleted).toBe(false);
  });
});

describe("SyncClient download -- tombstone added while the download was in flight", () => {
  async function setup(deletedFiles: Record<string, number>, midDownload: () => void) {
    const vault = fakeVault();
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "note.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_vaultId, paths, onFile) => {
        midDownload(); // the user deletes note.md while it downloads
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
      }),
    });
    const store = hashStore();
    return { client: makeClient(transport, vault, fakeFileManager(), deletedFiles, store), vault, store };
  }

  it("doesn't write the file back, keeps the user's tombstone, and records no merge base", async () => {
    const deletedFiles: Record<string, number> = {};
    const { client, vault, store } = await setup(deletedFiles, () => {
      deletedFiles["note.md"] = 999;
    });

    await client.sync();

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written).not.toContain("note.md");
    expect(deletedFiles["note.md"]).toBe(999);
    expect(store.set).not.toHaveBeenCalled();
  });

  it("keeps the remote content as a conflict copy instead of discarding it (e.g. renamed mid-download)", async () => {
    // Otherwise the next Delta's tombstone deletes the server's newer version and that edit is gone.
    const deletedFiles: Record<string, number> = {};
    const { client, vault } = await setup(deletedFiles, () => {
      deletedFiles["note.md"] = 999;
    });

    await client.sync();

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written.some((p) => p.includes(".sync-conflict-"))).toBe(true);
    expect(written).not.toContain("note.md");
  });

  it("doesn't count the skipped file as downloaded", async () => {
    const deletedFiles: Record<string, number> = {};
    const { client } = await setup(deletedFiles, () => {
      deletedFiles["note.md"] = 999;
    });

    const result = await client.sync();

    expect(result.downloaded).toBe(0);
  });

  it("still downloads over a tombstone that was sent with this Delta (the server's newer edit wins)", async () => {
    const deletedFiles: Record<string, number> = { "note.md": 100 };
    const { client, vault } = await setup(deletedFiles, () => {});

    await client.sync();

    expect(vault.createBinary.mock.calls.length + vault.adapter.writeBinary.mock.calls.length).toBeGreaterThan(0);
    expect(deletedFiles["note.md"]).toBeUndefined();
  });
});

describe("SyncClient upload ack -- the hash recorded is the one actually uploaded", () => {
  // The scan's hash came from ContentHashCache (no read), and the file changed before the upload
  // re-read it: the server got the new content, not the scanned hash.
  async function setup(deletedFiles: Record<string, number>, midUpload: () => void) {
    const vault = fakeVault();
    const uploaded = new TextEncoder().encode("edited after the scan").buffer;
    const file = makeFile("Untitled.md", uploaded);
    vault.getFiles.mockReturnValue([file]);
    vault.readBinary.mockImplementation(async () => uploaded);
    vault.adapter.exists.mockImplementation(async (p: string) => p === "Untitled.md");
    vault.adapter.readBinary.mockImplementation(async () => uploaded);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "Untitled.md" ? file : null));
    const hashCache = {
      getMany: vi.fn(async () => new Map()),
      getHash: vi.fn(async () => "scanned-hash"),
      setMany: vi.fn(),
    };
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: ["Untitled.md"], needDownload: [] })),
      uploadBatch: vi.fn(async (_vaultId, files, onAck) => {
        midUpload();
        for (const f of files) onAck({ path: f.path, ok: true, error: "" });
      }),
    });
    const store = hashStore();
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, store, async () => {}, { hashCache });
    return { client, store, uploadedHash: await sha256(uploaded) };
  }

  it("for a path tombstoned mid-upload", async () => {
    const deletedFiles: Record<string, number> = {};
    const { client, store, uploadedHash } = await setup(deletedFiles, () => {
      deletedFiles["Untitled.md"] = 999;
    });

    await client.sync();

    expect(store.set).toHaveBeenCalledWith("Untitled.md", uploadedHash, expect.anything()); // (+ the uploaded mtime)
  });

  it("as the merge base of an ordinary upload", async () => {
    const { client, store, uploadedHash } = await setup({}, () => {});

    await client.sync();

    expect(store.set).toHaveBeenCalledWith("Untitled.md", uploadedHash, expect.anything()); // (+ the uploaded mtime)
  });
});

describe("SyncClient.failedDownloadPaths", () => {
  it("lists the paths whose download still failed after the in-sync retries", async () => {
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "x.md", modified_at_ms: 1, size_bytes: 1, content_hash: "h", is_deleted: false }] })),
      downloadBatch: vi.fn(async (_vaultId, paths: string[]) => ({ downloadedCount: 0, failedPaths: paths })),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      const client = makeClient(transport, fakeVault(), fakeFileManager(), {}, hashStore());
      const result = await client.sync();
      expect(result.failed).toBe(1);
      expect([...client.failedDownloadPaths]).toEqual(["x.md"]);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }
  });
});

describe("SyncClient upload batching -- a path listed both as a file and as a tombstone", () => {
  it("is sized by its file entry, not the tombstone's 0 bytes", async () => {
    const vault = fakeVault();
    const big = 15 * 1024 * 1024;
    const mk = (p: string) => {
      const f = new TFile();
      f.path = p;
      f.stat = { mtime: 1, size: big, ctime: 0 };
      return f;
    };
    const files = [mk("a.md"), mk("b.md")];
    vault.getFiles.mockReturnValue(files);
    vault.adapter.exists.mockImplementation(async () => true);
    vault.adapter.readBinary.mockImplementation(async () => new ArrayBuffer(1));
    const hashCache = { getMany: vi.fn(async () => new Map()), getHash: vi.fn(async () => "h"), setMany: vi.fn() };
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: ["a.md", "b.md"], needDownload: [] })),
      uploadBatch: vi.fn(async (_v, batch, onAck) => {
        for (const f of batch) onAck({ path: f.path, ok: true, error: "" });
      }),
    });
    // a.md was deleted and re-created: its old tombstone goes out in the same Delta as the file.
    const client = makeClient(transport, vault, fakeFileManager(), { "a.md": 5 }, hashStore(), async () => {}, { hashCache });

    await client.sync();

    // 2 x 15 MiB doesn't fit one 20 MiB batch.
    expect(transport.uploadBatch).toHaveBeenCalledTimes(2);
  });
});

describe("SyncClient -- merge bases of deleted paths", () => {
  it("a server-deleted folder drops the hashes of everything under it", async () => {
    const vault = fakeVault();
    const folder = new TFolder();
    folder.path = "X";
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "X" ? folder : null));
    const store = hashStore();
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, store);

    await client.applyPushedFileChange({ path: "X", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(store.deletePrefix).toHaveBeenCalledWith("X/");
  });

  it("a local deletion's hash is dropped once the server confirms its tombstone (3-1)", async () => {
    const transport = fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) });
    const store = hashStore();
    const client = makeClient(transport, fakeVault(), fakeFileManager(), { "gone.md": 5 }, store);

    await client.sync();

    expect(store.delete).toHaveBeenCalledWith("gone.md");
  });
});

describe("SyncClient download -- skipped paths never touch the vault", () => {
  it("a pushed download over a pending local tombstone doesn't recreate its parent folder", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("x").buffer;
    const hash = await sha256(content);
    const transport = fakeTransport({
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: 0, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, vault, fakeFileManager(), { "A/무제.md": 1 }, hashStore());

    await client.applyPushedFileChange({ path: "A/무제.md", modified_at_ms: 1, size_bytes: 1, content_hash: hash, is_deleted: false });

    expect(vault.createFolder).not.toHaveBeenCalled();
    expect(vault.adapter.mkdir).not.toHaveBeenCalled();
  });
});

describe("SyncClient download -- deleted while the download was already past the first check", () => {
  it("doesn't write the file and keeps the user's tombstone", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = {};
    // note.md exists locally, so the download first attempts a merge -- and the user deletes it
    // while that merge awaits its base hash (merge/history/backup take a while).
    vault.adapter.exists.mockImplementation(async (p: string) => p === "note.md");
    vault.adapter.readBinary.mockImplementation(async () => new TextEncoder().encode("local").buffer);
    const store = hashStore();
    store.get.mockImplementation(async () => {
      deletedFiles["note.md"] = 999;
      return null;
    });
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "note.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, store);

    await client.sync();

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written).not.toContain("note.md");
    expect(deletedFiles["note.md"]).toBe(999);
  });
});

describe("SyncClient download -- deleted while the file was being written", () => {
  it("keeps the user's tombstone (only the one this Delta sent may be cleared)", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = {};
    vault.createBinary.mockImplementation(async (p: string) => {
      if (p === "note.md") deletedFiles["note.md"] = 999; // the user deletes it as it lands
    });
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "note.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, hashStore());

    await client.sync();

    expect(deletedFiles["note.md"]).toBe(999);
  });
});

describe("SyncClient -- conflict copy for a download whose folder the user just deleted", () => {
  it("goes to the vault root instead of recreating the folder", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = {};
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "F/a.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        deletedFiles["F"] = 999; // the user deletes folder F mid-download
        deletedFiles["F/a.md"] = 999;
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, hashStore());

    await client.sync();

    expect(vault.createFolder).not.toHaveBeenCalled();
    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^a\.sync-conflict-.*\.md$/);
  });
});

describe("SyncClient 3-1 -- a confirmed deletion whose path was re-created mid-sync", () => {
  it("still drops the deleted note's merge base", async () => {
    const deletedFiles: Record<string, number> = { "a.md": 5 };
    const transport = fakeTransport({
      delta: vi.fn(async () => {
        delete deletedFiles["a.md"]; // the user re-creates a.md while the Delta is in flight
        return { needUpload: [], needDownload: [] };
      }),
    });
    const store = hashStore();
    const client = makeClient(transport, fakeVault(), fakeFileManager(), deletedFiles, store);

    await client.sync();

    expect(store.delete).toHaveBeenCalledWith("a.md");
  });
});

describe("SyncClient pushed download over a pending local tombstone", () => {
  it("leaves it for the next Delta to decide: no write, no conflict copy, tombstone kept", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("theirs").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = { "b.md": 100 };
    const transport = fakeTransport({
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        await onFile({ path: paths[0], mtimeMs: 200, data: content, contentHash: hash });
        return { downloadedCount: 0, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, hashStore());

    await client.applyPushedFileChange({ path: "b.md", modified_at_ms: 200, size_bytes: content.byteLength, content_hash: hash, is_deleted: false });

    expect(vault.createBinary).not.toHaveBeenCalled();
    expect(vault.adapter.writeBinary).not.toHaveBeenCalled();
    expect(deletedFiles["b.md"]).toBe(100);
  });
});

describe("SyncClient.sentTombstones -- cleared once the full sync is over", () => {
  it("a later pushed download on the same client doesn't treat an old sent tombstone as confirmed", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("x").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = { "keep.md": 7 };
    let pushed = false;
    const transport = fakeTransport({
      // The first Delta reports keep.md as needing download -> its tombstone stays (sent, unconfirmed).
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "keep.md", modified_at_ms: 1, size_bytes: 1, content_hash: "other", is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        if (!pushed) return { downloadedCount: 0, failedPaths: paths }; // the full sync's downloads all fail
        await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: 1, failedPaths: [] };
      }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, hashStore());
      await client.sync();
      pushed = true;
      await client.applyPushedFileChange({ path: "keep.md", modified_at_ms: 1, size_bytes: 1, content_hash: hash, is_deleted: false });
      const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
      expect(written).not.toContain("keep.md");
      expect(deletedFiles["keep.md"]).toBe(7);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }
  });
});

describe("SyncClient download -- deleted while the conflict-marker merge was backing up the local version", () => {
  it("doesn't write the merged file back", async () => {
    const enc = (t: string) => new TextEncoder().encode(t).buffer;
    const base = "line1\nline2\nline3";
    const local = "line1\nlocal-line2\nline3";
    const remote = enc("line1\nremote-line2\nline3");
    const baseHash = await sha256(enc(base));
    const remoteHash = await sha256(remote);
    const vault = fakeVault();
    const file = makeFile("c.md", enc(local));
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "c.md" ? file : null));
    vault.readBinary.mockResolvedValue(enc(local));
    const deletedFiles: Record<string, number> = {};
    vault.createBinary.mockImplementation(async (p: string) => {
      if (p.includes(".sync-conflict-")) deletedFiles["c.md"] = 999; // the user deletes c.md during the backup
    });
    const transport = fakeTransport({
      getHistory: vi.fn(async () => [{ history_id: 3, modified_at_ms: 0, size_bytes: base.length, content_hash: baseHash, device_name: "d", user_name: "u", deleted: false }]),
      downloadHistoryVersion: vi.fn(async () => ({ data: enc(base), path: "c.md", contentHash: baseHash })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: remote, contentHash: remoteHash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
      }),
    });
    const store = hashStore();
    store.get.mockImplementation(async () => baseHash);
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, store);

    await client.applyPushedFileChange({ path: "c.md", modified_at_ms: 1, size_bytes: remote.byteLength, content_hash: remoteHash, is_deleted: false });

    expect(vault.modifyBinary).not.toHaveBeenCalled();
    expect(deletedFiles["c.md"]).toBe(999);
  });
});

describe("SyncClient.applyServerDeletion -- a folder that isn't empty", () => {
  it("isn't trashed: its files are judged one by one, a folder tombstone alone mustn't take them with it", async () => {
    const vault = fakeVault();
    const folder = new TFolder();
    folder.path = "F";
    const child = new TFile();
    child.path = "F/new.md";
    folder.children = [child];
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "F" ? folder : null));
    const fileManager = fakeFileManager();
    const client = makeClient(fakeTransport(), vault, fileManager, {}, hashStore());

    await client.applyPushedFileChange({ path: "F", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(fileManager.trashFile).not.toHaveBeenCalled();
  });

  it("an empty one still is", async () => {
    const vault = fakeVault();
    const folder = new TFolder();
    folder.path = "E";
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "E" ? folder : null));
    const fileManager = fakeFileManager();
    const client = makeClient(fakeTransport(), vault, fileManager, {}, hashStore());

    await client.applyPushedFileChange({ path: "E", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(fileManager.trashFile).toHaveBeenCalledWith(folder);
  });
});

describe("SyncClient download count -- a skipped file in a batch that's retried", () => {
  it("is subtracted once, not once per attempt", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("x").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = {};
    let attempt = 0;
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "s.md", modified_at_ms: 1, size_bytes: 1, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        attempt++;
        deletedFiles["s.md"] = 999; // deleted mid-sync -> skipped
        await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        if (attempt === 1) throw new Error("stream dropped after the file");
        return { downloadedCount: 1, failedPaths: [] };
      }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, hashStore());
      const result = await client.sync();
      expect(result.downloaded).toBe(0);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }
  });
});

describe("SyncClient.skippedDownloadCount", () => {
  it("tells the caller a pushed download was skipped", async () => {
    const content = new TextEncoder().encode("x").buffer;
    const hash = await sha256(content);
    const transport = fakeTransport({
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: 0, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, fakeVault(), fakeFileManager(), { "a.md": 1 }, hashStore());

    await client.applyPushedFileChange({ path: "a.md", modified_at_ms: 1, size_bytes: 1, content_hash: hash, is_deleted: false });

    expect(client.skippedDownloadCount).toBe(1);
  });
});

describe("SyncClient 3-2 -- server deletions are applied deepest path first", () => {
  it("so a folder whose files the same Delta deletes is empty by the time its own deletion comes up", async () => {
    const vault = fakeVault();
    const folder = new TFolder();
    folder.path = "F";
    const child = new TFile();
    child.path = "F/a.md";
    folder.children = [child];
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "F" ? folder : p === "F/a.md" && folder.children.length ? child : null));
    const fileManager = fakeFileManager();
    fileManager.trashFile.mockImplementation(async (f: TFile | TFolder) => {
      if (f === child) folder.children = [];
    });
    const transport = fakeTransport({
      delta: vi.fn(async () => ({
        needUpload: [],
        needDownload: [
          { path: "F", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true },
          { path: "F/a.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true },
        ],
      })),
    });
    const client = makeClient(transport, vault, fileManager, {}, hashStore());

    await client.sync();

    expect(fileManager.trashFile.mock.calls.map((c) => (c[0] as { path: string }).path)).toEqual(["F/a.md", "F"]);
  });
});

describe("SyncClient -- the scan cache forgets deleted paths along with their merge base", () => {
  const cacheFake = () => ({ getMany: vi.fn(async () => new Map()), getHash: vi.fn(), setMany: vi.fn(), delete: vi.fn(), deletePrefix: vi.fn() });

  it("when the server confirms a local deletion (3-1)", async () => {
    const hashCache = cacheFake();
    const transport = fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) });
    const client = makeClient(transport, fakeVault(), fakeFileManager(), { "gone.md": 5 }, hashStore(), async () => {}, { hashCache });
    await client.sync();
    expect(hashCache.delete).toHaveBeenCalledWith("gone.md");
  });

  it("when a server deletion is applied (and a folder's whole prefix)", async () => {
    const hashCache = cacheFake();
    const vault = fakeVault();
    const folder = new TFolder();
    folder.path = "E";
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "E" ? folder : null));
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore(), async () => {}, { hashCache });
    await client.applyPushedFileChange({ path: "E", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });
    expect(hashCache.delete).toHaveBeenCalledWith("E");
    expect(hashCache.deletePrefix).toHaveBeenCalledWith("E/");
  });
});

describe("SyncClient -- a download that leaves the local version in place still records the server's hash", () => {
  it("client-wins: the remote is only backed up, but it's now the server copy this device has seen", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("theirs").buffer;
    const hash = await sha256(content);
    const file = makeFile("k.md", content);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "k.md" ? file : null));
    const transport = fakeTransport({
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: 1, failedPaths: [] };
      }),
    });
    const store = hashStore();
    const client = makeClient(transport, vault, fakeFileManager(), {}, store, async () => {}, { conflictResolution: "client-wins" });

    await client.applyPushedFileChange({ path: "k.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false });

    expect(store.setServerHash).toHaveBeenCalledWith("k.md", hash);
    expect(store.set).not.toHaveBeenCalled();
  });
});

describe("SyncClient download count -- a skipped file whose batch never succeeds", () => {
  it("isn't subtracted (it was never counted), so the count can't go negative", async () => {
    const deletedFiles: Record<string, number> = {};
    const content = new TextEncoder().encode("x").buffer;
    const hash = await sha256(content);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "s.md", modified_at_ms: 1, size_bytes: 1, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        deletedFiles["s.md"] = 999; // deleted mid-sync -> skipped
        await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        throw new Error("stream keeps dropping");
      }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      const client = makeClient(transport, fakeVault(), fakeFileManager(), deletedFiles, hashStore());
      const result = await client.sync();
      expect(result.downloaded).toBe(0);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }
  });
});

describe("SyncClient -- backfilling merge bases for files already in sync", () => {
  it("records one for a scanned file the server agrees with and that has none yet (synced before bases were recorded) -- or a stale one (e.g. another vault's, imported from the old shared store)", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    const b = new TextEncoder().encode("b").buffer;
    const fa = makeFile("a.md", a);
    const fb = makeFile("b.md", b);
    vault.getFiles.mockReturnValue([fa, fb]);
    vault.readBinary.mockImplementation(async (f: TFile) => (f === fa ? a : b));
    const transport = fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) });
    const store = hashStore();
    store.get.mockImplementation(async (p?: string) => (p === "b.md" ? "already" : null));
    const client = makeClient(transport, vault, fakeFileManager(), {}, store);

    await client.sync();

    expect(store.setMany).toHaveBeenCalledWith([["a.md", await sha256(a)], ["b.md", await sha256(b)]]);
  });

  it("not for a file whose merge base already is its synced hash", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    const fa = makeFile("a.md", a);
    vault.getFiles.mockReturnValue([fa]);
    vault.readBinary.mockImplementation(async () => a);
    const synced = await sha256(a);
    const store = hashStore();
    store.get.mockImplementation(async () => synced);
    const client = makeClient(fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) }), vault, fakeFileManager(), {}, store);

    await client.sync();

    expect(store.setMany).toHaveBeenCalledWith([]);
  });

  it("not for a file the Delta says differs from the server", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    const fa = makeFile("a.md", a);
    vault.getFiles.mockReturnValue([fa]);
    vault.readBinary.mockImplementation(async () => a);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: ["a.md"], needDownload: [] })),
      uploadBatch: vi.fn(async (_v, files, onAck) => {
        for (const f of files) onAck({ path: f.path, ok: false, error: "x" });
      }),
    });
    const store = hashStore();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      const client = makeClient(transport, vault, fakeFileManager(), {}, store);
      await client.sync();
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }
    expect(store.setMany).not.toHaveBeenCalledWith(expect.arrayContaining([expect.arrayContaining(["a.md"])]));
  });
});

describe("SyncClient backfill -- a record with only a server hash (client-wins) still gets its merge base", () => {
  it("checks for the merge base itself, not the server-or-base hash", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    const fa = makeFile("a.md", a);
    vault.getFiles.mockReturnValue([fa]);
    vault.readBinary.mockImplementation(async () => a);
    const transport = fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) });
    const store = hashStore();
    store.getServerHashes.mockImplementation(async () => new Map([["a.md", "server-only"]]));
    store.getMany.mockImplementation(async () => new Map()); // no merge base
    const client = makeClient(transport, vault, fakeFileManager(), {}, store);

    await client.sync();

    expect(store.setMany).toHaveBeenCalledWith([["a.md", await sha256(a)]]);
  });
});

describe("SyncClient -- conditional deletes (the server deletes only the version this device had)", () => {
  function setup(deletedFiles: Record<string, number>, delta: ReturnType<typeof vi.fn>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const transport = fakeTransport({ delta: delta as any });
    const store = hashStore();
    store.get.mockImplementation(async (p?: string) => (p === "known.md" ? "h-known" : null));
    return { client: makeClient(transport, fakeVault(), fakeFileManager(), deletedFiles, store), transport };
  }

  it("sends each tombstone's base_hash (\"\" when unknown) and the last synced change id", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    const { client } = setup({ "known.md": 1, "unknown.md": 2 }, delta);
    client.syncedChangeId = 41;

    await client.sync();

    expect(delta).toHaveBeenCalledWith(
      "myvault",
      expect.arrayContaining([
        expect.objectContaining({ path: "known.md", is_deleted: true, base_hash: "h-known" }),
        expect.objectContaining({ path: "unknown.md", is_deleted: true, base_hash: "" }),
      ]),
      { syncedChangeId: 41 }
    );
  });

  it("sends 0 when this device never completed a sync (still a conditional request)", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    const { client } = setup({}, delta);

    await client.sync();

    expect(delta).toHaveBeenCalledWith("myvault", [], { syncedChangeId: 0 });
  });

  it("reports the deletes the server refused; the server's version comes back and the tombstone goes", async () => {
    const content = new TextEncoder().encode("theirs").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = { "known.md": 5 };
    const delta = vi.fn(async () => ({
      needUpload: [],
      needDownload: [{ path: "known.md", modified_at_ms: 9, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }],
      conflicts: ["known.md"],
    }));
    const { client, transport } = setup(deletedFiles, delta);
    transport.downloadBatch = vi.fn(async (_v, paths, onFile) => {
      const ok = await onFile({ path: paths[0], mtimeMs: 9, data: content, contentHash: hash });
      return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
    });

    await client.sync();

    expect([...client.rejectedDeletions]).toEqual(["known.md"]);
    expect(deletedFiles["known.md"]).toBeUndefined();
  });

  it("every conflict the server reports is collected (the server reports only tombstones whose base_hash/local_hash is a version in that path's history)", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [], conflicts: ["Untitled.md", "other.md"] }));
    const { client } = setup({ "Untitled.md": 5, "other.md": 6 }, delta);

    await client.sync();

    expect([...client.rejectedDeletions].sort()).toEqual(["Untitled.md", "other.md"]);
  });

  it("hands back the server's change id once a sync applied everything", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [], latestChangeId: 77 }));
    const { client } = setup({}, delta);

    await client.sync();

    expect(client.newSyncedChangeId).toBe(77);
  });

  it("doesn't when a download failed (this device hasn't seen everything up to that id)", async () => {
    const delta = vi.fn(async () => ({
      needUpload: [],
      needDownload: [{ path: "d.md", modified_at_ms: 1, size_bytes: 1, content_hash: "h", is_deleted: false }],
      latestChangeId: 77,
    }));
    const { client, transport } = setup({}, delta);
    transport.downloadBatch = vi.fn(async (_v, paths: string[]) => ({ downloadedCount: 0, failedPaths: paths }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      await client.sync();
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }

    expect(client.newSyncedChangeId).toBeUndefined();
  });

  it("doesn't with an older server that sends no change id", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    const { client } = setup({}, delta);

    await client.sync();

    expect(client.newSyncedChangeId).toBeUndefined();
  });
});

describe("SyncClient -- conditional deletes, review follow-ups", () => {
  it("a tombstone added while the base hashes are being read wasn't sent -- 3-1 must not clear it", async () => {
    const deletedFiles: Record<string, number> = { "a.md": 1 };
    const transport = fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) });
    const store = hashStore();
    store.getServerHashes.mockImplementation(async () => {
      deletedFiles["late.md"] = 2; // the user deletes late.md during this read
      return new Map();
    });
    const client = makeClient(transport, fakeVault(), fakeFileManager(), deletedFiles, store);

    await client.sync();

    expect(deletedFiles["late.md"]).toBe(2);
  });

  it("sends the cursor's stamp along with it, and hands back the new stamp", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [], latestChangeId: 9, latestChangeStamp: 909 }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), {}, hashStore());
    client.syncedChangeId = 5;
    client.syncedChangeStamp = 505;

    await client.sync();

    expect(delta).toHaveBeenCalledWith("myvault", [], { syncedChangeId: 5, syncedChangeStamp: 505 });
    expect(client.newSyncedChangeId).toBe(9);
    expect(client.newSyncedChangeStamp).toBe(909);
  });

  it("doesn't advance the cursor when an upload failed (the server's version there was skipped, not seen)", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    const x = makeFile("x.md", a);
    vault.getFiles.mockReturnValue([x]);
    vault.readBinary.mockImplementation(async () => a);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "x.md" ? x : null)); // re-readable on retry
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: ["x.md"], needDownload: [], latestChangeId: 9, latestChangeStamp: 1 })),
      uploadBatch: vi.fn(async (_v, files, onAck) => {
        for (const f of files) onAck({ path: f.path, ok: false, error: "no" });
      }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore());
      await client.sync();
      expect(client.newSyncedChangeId).toBeUndefined();
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }
  });

  it("a download skipped for a mid-sync delete records the server's hash it backed up", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    const deletedFiles: Record<string, number> = {};
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "n.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        deletedFiles["n.md"] = 999;
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
      }),
    });
    const store = hashStore();
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, store);

    await client.sync();

    // So the next tombstone's base_hash is that version -- the server then deletes exactly it.
    expect(store.setServerHash).toHaveBeenCalledWith("n.md", hash);
  });

  it("reports refused deletes from every attempt of a retried sync", async () => {
    let attempt = 0;
    const transport = fakeTransport({
      delta: vi.fn(async () => {
        attempt++;
        if (attempt === 1) return { needUpload: [], needDownload: [], conflicts: ["a.md"] };
        return { needUpload: [], needDownload: [] };
      }),
    });
    const store = hashStore();
    store.get.mockImplementation(async (p?: string) => (p === "a.md" ? "h-a" : null)); // a version this device had
    let failOnce = true;
    store.setMany.mockImplementation(() => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient");
      }
    });
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    vault.getFiles.mockReturnValue([makeFile("in-sync.md", a)]);
    vault.readBinary.mockImplementation(async () => a);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    try {
      const client = makeClient(transport, vault, fakeFileManager(), { "a.md": 1 }, store);
      await client.sync();
      expect([...client.rejectedDeletions]).toEqual(["a.md"]);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).window = globalThis;
    }
  });
});

describe("SyncClient.rejectedDeletions -- per sync() call", () => {
  it("starts empty again on the next sync() of the same client", async () => {
    let n = 0;
    const transport = fakeTransport({
      delta: vi.fn(async () => (++n === 1 ? { needUpload: [], needDownload: [], conflicts: ["a.md"] } : { needUpload: [], needDownload: [] })),
    });
    const client = makeClient(transport, fakeVault(), fakeFileManager(), {}, hashStore());

    await client.sync();
    await client.sync();

    expect(client.rejectedDeletions.size).toBe(0);
  });
});

describe("SyncClient -- tombstones, third review", () => {
  it("a tombstone for a path that's a live file again isn't sent (the server would take it over the file) -- it goes", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("back").buffer;
    vault.getFiles.mockReturnValue([makeFile("p/plugin.js", a)]);
    vault.readBinary.mockImplementation(async () => a);
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    const deletedFiles: Record<string, number> = { "p/plugin.js": 5 };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), vault, fakeFileManager(), deletedFiles, hashStore());

    await client.sync();

    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; is_deleted: boolean }>])[1];
    expect(sent.filter((f) => f.path === "p/plugin.js").map((f) => f.is_deleted)).toEqual([false]);
    expect(deletedFiles["p/plugin.js"]).toBeUndefined();
  });

  it("an existing tombstone for a now-ignored path is kept as it is (with its version), never sent, and its merge base is left alone", async () => {
    // Made before the path was ignored: the user's delete still applies once it no longer is.
    const deletedFiles: Record<string, number> = { "private/x.md": 5 };
    const store = hashStore();
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), deletedFiles, store, async () => {}, { ignorePatterns: "private" });
    client.tombstoneVersions = { "private/x.md": { mtime: 1, size: 1, hash: "h", stamp: 5 } };

    await client.sync();

    expect(deletedFiles["private/x.md"]).toBe(5);
    expect(client.tombstoneVersions["private/x.md"]).toMatchObject({ hash: "h", stamp: 5 });
    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string }>])[1];
    expect(sent.some((f) => f.path === "private/x.md")).toBe(false);
    expect(store.delete).not.toHaveBeenCalledWith("private/x.md");
  });

  it("... and goes out once the path is no longer ignored (with its recorded version)", async () => {
    const deletedFiles: Record<string, number> = { "private/x.md": 5 };
    const versions = { "private/x.md": { mtime: 1, size: 1, hash: "h", stamp: 5 } };
    const ignoring = makeClient(fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) }), fakeVault(), fakeFileManager(), deletedFiles, hashStore(), async () => {}, { ignorePatterns: "private" });
    ignoring.tombstoneVersions = versions;
    await ignoring.sync();

    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), deletedFiles, hashStore(), async () => {}, { ignorePatterns: "" });
    client.tombstoneVersions = versions;
    await client.sync();

    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; is_deleted: boolean; local_hash?: string }>])[1];
    expect(sent.find((f) => f.path === "private/x.md")).toMatchObject({ is_deleted: true, local_hash: "h" });
  });

  it("a server deletion of a file with unsynced local edits keeps a copy of them before trashing it", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("edited here, not uploaded yet").buffer;
    const file = makeFile("note.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "note.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const store = hashStore();
    store.get.mockImplementation(async () => "the-last-synced-version");
    const fileManager = fakeFileManager();
    const client = makeClient(fakeTransport(), vault, fileManager, {}, store);

    await client.applyPushedFileChange({ path: "note.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    const written = vault.createBinary.mock.calls.map((c) => String(c[0]));
    expect(written.some((p) => p.includes(".sync-conflict-"))).toBe(true);
    expect(fileManager.trashFile).toHaveBeenCalledWith(file);
  });

  it("no copy when the local file is exactly the last synced version", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("same").buffer;
    const file = makeFile("note.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "note.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    const store = hashStore();
    const synced = await sha256(local);
    store.get.mockImplementation(async () => synced);
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, store);

    await client.applyPushedFileChange({ path: "note.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});

describe("SyncClient -- fourth review", () => {
  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = globalThis;
  });

  it("a mid-sync-deleted download whose conflict copy can't be written isn't counted as seen (the cursor mustn't pass that version)", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    const vault = fakeVault();
    vault.createBinary.mockImplementation(async () => {
      throw new Error("disk full");
    });
    vault.adapter.writeBinary.mockImplementation(async () => {
      throw new Error("disk full");
    });
    const deletedFiles: Record<string, number> = {};
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "note.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }], latestChangeId: 9 })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        deletedFiles["note.md"] = 999;
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
      }),
    });
    const store = hashStore();
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, store);

    await client.sync();

    expect(client.newSyncedChangeId).toBeUndefined();
    expect(store.setServerHash).not.toHaveBeenCalled();
  });

  it("client-wins: if the remote's conflict copy can't be written, its hash isn't recorded as seen", async () => {
    const vault = fakeVault();
    vault.createBinary.mockImplementation(async () => {
      throw new Error("disk full");
    });
    vault.adapter.writeBinary.mockImplementation(async () => {
      throw new Error("disk full");
    });
    const content = new TextEncoder().encode("theirs").buffer;
    const hash = await sha256(content);
    const file = makeFile("k.md", content);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "k.md" ? file : null));
    const transport = fakeTransport({
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
      }),
    });
    const store = hashStore();
    const client = makeClient(transport, vault, fakeFileManager(), {}, store, async () => {}, { conflictResolution: "client-wins" });

    await client.applyPushedFileChange({ path: "k.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false });

    expect(store.setServerHash).not.toHaveBeenCalled();
  });

  it("this plugin's own data.json is never synced, whatever the ignore list says (it holds this device's cursor and tombstones)", async () => {
    const transport = fakeTransport();
    const client = makeClient(transport, fakeVault(), fakeFileManager(), {}, hashStore(), async () => {}, { ignorePatterns: "", ownDataPath: ".obsidian/plugins/pumice/data.json" });

    await client.applyPushedFileChange({ path: ".obsidian/plugins/pumice/data.json", modified_at_ms: 1, size_bytes: 1, content_hash: "h", is_deleted: false });

    expect(transport.downloadBatch).not.toHaveBeenCalled();
  });

  it("a server deletion of a config file (outside the vault index) with unsynced edits keeps a copy too", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("my snippet edits").buffer;
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".obsidian/snippets/x.css");
    vault.adapter.readBinary.mockImplementation(async () => local);
    const store = hashStore();
    store.get.mockImplementation(async () => "the-last-synced-version");
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, store);

    await client.applyPushedFileChange({ path: ".obsidian/snippets/x.css", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    const copies = written.filter((p) => p.includes(".sync-conflict-"));
    // Outside the config dir: a copy there would keep a removed plugin's folder alive (and sync
    // into every device's config).
    expect(copies).toHaveLength(1);
    expect(copies[0].startsWith(".obsidian/")).toBe(false);
    expect(copies[0]).toContain("snippets");
    expect(vault.adapter.trashSystem).toHaveBeenCalledWith(".obsidian/snippets/x.css");
  });
});

describe("SyncClient -- fifth review", () => {
  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = globalThis;
  });

  it("an ignored path the server lists is never downloaded (this plugin's own data.json, or a path added to the ignore list)", async () => {
    const transport = fakeTransport({
      delta: vi.fn(async () => ({
        needUpload: [],
        needDownload: [
          { path: ".obsidian/plugins/pumice/data.json", modified_at_ms: 1, size_bytes: 1, content_hash: "h", is_deleted: false },
          { path: "private/x.md", modified_at_ms: 1, size_bytes: 1, content_hash: "h", is_deleted: true },
        ],
      })),
    });
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async () => true);
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore(), async () => {}, { ignorePatterns: "private", ownDataPath: ".obsidian/plugins/pumice/data.json" });

    await client.sync();

    expect(transport.downloadBatch).not.toHaveBeenCalled();
    expect(vault.adapter.trashSystem).not.toHaveBeenCalled();
    expect(vault.adapter.remove).not.toHaveBeenCalled();
  });

  it("a conflict copy that can't be written doesn't fail the download (a retry would hit it again), but holds the cursor back", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    const vault = fakeVault();
    vault.createBinary.mockImplementation(async () => {
      throw new Error("name too long");
    });
    vault.adapter.writeBinary.mockImplementation(async () => {
      throw new Error("name too long");
    });
    const deletedFiles: Record<string, number> = {};
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    const downloadBatch = vi.fn(async (_v: string, paths: string[], onFile: (f: unknown) => Promise<boolean>) => {
      deletedFiles["note.md"] = 999;
      const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
      return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
    });
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "note.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }], latestChangeId: 9 })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      downloadBatch: downloadBatch as any,
    });
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, hashStore());

    await client.sync();

    expect(client.failedDownloadPaths.size).toBe(0);
    expect(downloadBatch).toHaveBeenCalledTimes(1);
    expect(client.newSyncedChangeId).toBeUndefined();
  });

  it("client-wins: a remote copy that can't be written isn't a failed download either, but holds the cursor back", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    const vault = fakeVault();
    vault.createBinary.mockImplementation(async () => {
      throw new Error("read-only folder");
    });
    vault.adapter.writeBinary.mockImplementation(async () => {
      throw new Error("read-only folder");
    });
    const content = new TextEncoder().encode("theirs").buffer;
    const hash = await sha256(content);
    const file = makeFile("k.md", new TextEncoder().encode("mine").buffer);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "k.md" ? file : null));
    const downloadBatch = vi.fn(async (_v: string, paths: string[], onFile: (f: unknown) => Promise<boolean>) => {
      const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
      return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
    });
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "k.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }], latestChangeId: 9 })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      downloadBatch: downloadBatch as any,
    });
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore(), async () => {}, { conflictResolution: "client-wins" });

    await client.sync();

    expect(client.failedDownloadPaths.size).toBe(0);
    expect(downloadBatch).toHaveBeenCalledTimes(1);
    expect(client.newSyncedChangeId).toBeUndefined();
  });

  it("a server deletion that couldn't be applied locally holds the cursor back (the file is still here)", async () => {
    const vault = fakeVault();
    const file = makeFile("a.md", new ArrayBuffer(0));
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "a.md" ? file : null));
    const fileManager = fakeFileManager();
    fileManager.trashFile.mockImplementation(async () => {
      throw new Error("locked");
    });
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "a.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true }], latestChangeId: 9 })),
    });
    const client = makeClient(transport, vault, fileManager, {}, hashStore());

    await client.sync();

    expect(client.newSyncedChangeId).toBeUndefined();
  });

  it("no copy before a server deletion when the local file is the server's version this device saw (a server-hash-only record)", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("kept under client-wins").buffer;
    const file = makeFile("k.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "k.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const store = hashStore(); // get() -> null: no merge base
    const seen = await sha256(local);
    store.getServerHashes.mockImplementation(async () => new Map([["k.md", seen]]));
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, store);

    await client.applyPushedFileChange({ path: "k.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.createBinary).not.toHaveBeenCalled();
  });

  it("no copy when nothing is known about the file (the trash keeps it; a copy would sync to every device)", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("?").buffer;
    const file = makeFile("u.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "u.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: "u.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});

describe("SyncClient -- sixth review", () => {
  it("a file deleted while the scan was running keeps its tombstone (the scan's view of it is stale), and goes out as a delete only", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    const fa = makeFile("a.md", a);
    vault.getFiles.mockReturnValue([fa]);
    const deletedFiles: Record<string, number> = {};
    vault.readBinary.mockImplementation(async () => {
      deletedFiles["a.md"] = Date.now() + 1; // the user deletes it right after it was read
      return a;
    });
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), vault, fakeFileManager(), deletedFiles, hashStore());

    await client.sync();

    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; is_deleted: boolean }>])[1];
    expect(sent.filter((f) => f.path === "a.md").map((f) => f.is_deleted)).toEqual([true]);
  });

  it("records which paths got the server's version written as-is (what a refused delete's notice may call restored)", async () => {
    const content = new TextEncoder().encode("theirs").buffer;
    const hash = await sha256(content);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "r.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, fakeVault(), fakeFileManager(), {}, hashStore());

    await client.sync();

    expect([...client.adoptedServerPaths]).toEqual(["r.md"]);
  });
});

describe("SyncClient -- seventh review", () => {
  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = globalThis;
  });

  it("an upload that couldn't even be prepared (file gone mid-sync) holds the cursor back -- the server's version there wasn't seen", async () => {
    const vault = fakeVault(); // exists() -> false: the file is gone by upload time
    const transport = fakeTransport({ delta: vi.fn(async () => ({ needUpload: ["note.md"], needDownload: [], latestChangeId: 9 })) });
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore());

    await client.sync();

    expect(client.newSyncedChangeId).toBeUndefined();
  });

  it("an attempt that fails before its downloads leaves no earlier attempt's failed paths behind", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    const transport = fakeTransport({
      delta: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    const client = makeClient(transport, fakeVault(), fakeFileManager(), {}, hashStore());
    client.failedDownloadPaths = new Set(["from-an-earlier-attempt.md"]);

    await expect(client.sync()).rejects.toThrow();

    expect([...client.failedDownloadPaths]).toEqual([]);
  });
});

describe("SyncClient -- eighth review", () => {
  it("a file deleted during the scan keeps its tombstone even if the clock went back meanwhile", async () => {
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    vault.getFiles.mockReturnValue([makeFile("a.md", a)]);
    const deletedFiles: Record<string, number> = {};
    vault.readBinary.mockImplementation(async () => {
      deletedFiles["a.md"] = Date.now() - 60_000; // stamped by a clock that just stepped back
      return a;
    });
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), vault, fakeFileManager(), deletedFiles, hashStore());

    await client.sync();

    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; is_deleted: boolean }>])[1];
    expect(sent.filter((f) => f.path === "a.md").map((f) => f.is_deleted)).toEqual([true]);
  });

  it("no copy of a plugin's own files before a server deletion (plugin state, not a note)", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("{\"changed\":true}").buffer;
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".obsidian/plugins/x/data.json");
    vault.adapter.readBinary.mockImplementation(async () => local);
    const store = hashStore();
    store.get.mockImplementation(async () => "the-last-synced-version");
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, store, async () => {}, { syncPlugins: true, syncPluginData: true });

    await client.applyPushedFileChange({ path: ".obsidian/plugins/x/data.json", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written.filter((p) => p.includes(".sync-conflict-"))).toEqual([]);
    expect(vault.adapter.remove).toHaveBeenCalledWith(".obsidian/plugins/x/data.json");
  });

  it("a server deletion of a note path not in the vault index isn't removed through the adapter (on a case-insensitive disk that's another spelling of a live note)", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async () => true); // "A.md" resolves to the live "a.md"
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: "A.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.adapter.trashSystem).not.toHaveBeenCalled();
    expect(vault.adapter.remove).not.toHaveBeenCalled();
  });
});

describe("SyncClient -- ninth review", () => {
  it("a server deletion of a note the vault index doesn't have yet (but is on disk) holds the cursor and keeps its merge base", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async (p: string) => p === "a/b.md");
    const store = hashStore();
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "a/b.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true }], latestChangeId: 9 })),
    });
    const client = makeClient(transport, vault, fakeFileManager(), {}, store);

    await client.sync();

    expect(client.newSyncedChangeId).toBeUndefined();
    expect(store.delete).not.toHaveBeenCalledWith("a/b.md");
  });

  it("... unless it's another spelling of a live note (case-insensitive disk): skipped, the cursor moves on", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async () => true);
    vault.getFiles.mockReturnValue([makeFile("a.md", new ArrayBuffer(0))]);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "A.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true }], latestChangeId: 9 })),
    });
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore());

    await client.sync();

    expect(vault.adapter.trashSystem).not.toHaveBeenCalled();
    expect(vault.adapter.remove).not.toHaveBeenCalled();
    expect(client.newSyncedChangeId).toBe(9);
  });

  it("no copy before a server deletion when the base isn't in this vault's history (another vault's, from the old shared store)", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("this vault's version").buffer;
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".obsidian/appearance.json");
    vault.adapter.readBinary.mockImplementation(async () => local);
    const store = hashStore();
    store.get.mockImplementation(async () => "another-vaults-hash");
    const transport = fakeTransport();
    vi.mocked(transport.getHistory).mockImplementation(async () => [{ history_id: 1, content_hash: "this-vaults-old-version", deleted: false }] as never);
    const client = makeClient(transport, vault, fakeFileManager(), {}, store);

    await client.applyPushedFileChange({ path: ".obsidian/appearance.json", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written.filter((p) => p.includes(".sync-conflict-"))).toEqual([]);
  });

  it("still a copy when the base is a version in this vault's history and the local file differs", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("edited here").buffer;
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".obsidian/appearance.json");
    vault.adapter.readBinary.mockImplementation(async () => local);
    const store = hashStore();
    store.get.mockImplementation(async () => "this-vaults-synced-version");
    const transport = fakeTransport();
    vi.mocked(transport.getHistory).mockImplementation(async () => [{ history_id: 1, content_hash: "this-vaults-synced-version", deleted: false }] as never);
    const client = makeClient(transport, vault, fakeFileManager(), {}, store);

    await client.applyPushedFileChange({ path: ".obsidian/appearance.json", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written.filter((p) => p.includes(".sync-conflict-"))).toHaveLength(1);
  });

  it("no copy when the base was recorded under another encryption key (E2EE turned on, or another password): it can't be compared", async () => {
    const vault = fakeVault();
    const local = new TextEncoder().encode("unchanged").buffer;
    const file = makeFile("n.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "n.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const store = hashStore();
    store.getEntry.mockImplementation(async () => ({ hash: "recorded-under-another-key", fp: "an-older-key" }));
    const transport = fakeTransport();
    vi.mocked(transport.getHistory).mockImplementation(async () => [{ history_id: 1, content_hash: "recorded-under-another-key", deleted: false }] as never);
    const client = makeClient(transport, vault, fakeFileManager(), {}, store, async () => {}, { e2eePassword: "now-on" });

    await client.applyPushedFileChange({ path: "n.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});

describe("SyncClient -- tenth review", () => {
  it("a server deletion under a dot-folder Obsidian never indexes is applied through the adapter (it'd never be indexed, the cursor would stay stuck)", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".stversions/a.md");
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: ".stversions/a.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true }], latestChangeId: 9 })),
    });
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore(), async () => {}, { ignorePatterns: "" });

    await client.sync();

    expect(vault.adapter.trashSystem).toHaveBeenCalledWith(".stversions/a.md");
    expect(client.newSyncedChangeId).toBe(9);
  });
});

describe("SyncClient -- a tombstone carries the version it deleted", () => {
  it("sends the deleted version's hash as local_hash (E2EE off: the plain hash)", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), { "a.md": 5 }, hashStore());
    client.tombstoneVersions = { "a.md": { mtime: 1, size: 1, hash: "h-deleted", stamp: 5 } };

    await client.sync();

    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; local_hash?: string }>])[1];
    expect(sent.find((f) => f.path === "a.md")?.local_hash).toBe("h-deleted");
  });

  it("under E2EE, the wire hash -- only if it was made with the current key", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), { "a.md": 5, "b.md": 5 }, hashStore(), async () => {}, { e2eePassword: "pw" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fp = await (client as any).currentKeyFingerprint();
    client.tombstoneVersions = {
      "a.md": { mtime: 1, size: 1, hash: "plain", wireHash: "wire-now", keyFingerprint: fp, stamp: 5 },
      "b.md": { mtime: 1, size: 1, hash: "plain", wireHash: "wire-old", keyFingerprint: "another", stamp: 5 },
    };

    await client.sync();

    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; local_hash?: string }>])[1];
    expect(sent.find((f) => f.path === "a.md")?.local_hash).toBe("wire-now");
    expect(sent.find((f) => f.path === "b.md")?.local_hash).toBeUndefined();
  });

  it("stamps the merge-base store with the current key fingerprint before writing", async () => {
    const store = hashStore() as ReturnType<typeof hashStore> & { keyFingerprint?: string };
    const client = makeClient(fakeTransport({ delta: vi.fn(async () => ({ needUpload: [], needDownload: [] })) }), fakeVault(), fakeFileManager(), {}, store, async () => {}, { e2eePassword: "pw" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fp = await (client as any).currentKeyFingerprint();

    await client.sync();

    expect(store.keyFingerprint).toBe(fp);
  });
});

describe("SyncClient -- eleventh review", () => {
  it("a recorded version is only for the tombstone it was recorded with (a later tombstone at that path doesn't inherit it)", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), { "p.js": 9 }, hashStore());
    client.tombstoneVersions = { "p.js": { mtime: 1, size: 1, hash: "an-earlier-delete", stamp: 5 } };

    await client.sync();

    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; local_hash?: string }>])[1];
    expect(sent.find((f) => f.path === "p.js")?.local_hash).toBeUndefined();
  });

  it("the same note under another Unicode normal form (NFD on macOS) is that note: trashed, the cursor moves on", async () => {
    const vault = fakeVault();
    const nfd = "\uD55C\uAE00.md".normalize("NFD");
    const nfc = nfd.normalize("NFC");
    const indexed = makeFile(nfd, new ArrayBuffer(0));
    vault.adapter.exists.mockImplementation(async () => true);
    vault.getFiles.mockReturnValue([indexed]);
    const fileManager = fakeFileManager();
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: nfc, modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true }], latestChangeId: 9 })),
    });
    const store = hashStore();
    const cache = { delete: vi.fn(), deletePrefix: vi.fn(), getMany: vi.fn(async () => new Map()), setMany: vi.fn(), set: vi.fn(), getHash: vi.fn(async () => "h"), getWireHash: vi.fn(async () => ({ hash: "h", size: 0 })) };
    const client = makeClient(transport, vault, fileManager, {}, store, async () => {}, { hashCache: cache });

    await client.sync();

    expect(fileManager.trashFile).toHaveBeenCalledWith(indexed);
    expect(client.newSyncedChangeId).toBe(9);
    // Its records are under the local spelling too.
    expect(store.delete).toHaveBeenCalledWith(nfd);
    expect(cache.delete).toHaveBeenCalledWith(nfd);
  });

  it("a case-only variant (another name) is still skipped, not trashed", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async () => true);
    vault.getFiles.mockReturnValue([makeFile("a.md", new ArrayBuffer(0))]);
    const fileManager = fakeFileManager();
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "A.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true }], latestChangeId: 9 })),
    });
    const client = makeClient(transport, vault, fileManager, {}, hashStore());

    await client.sync();

    expect(fileManager.trashFile).not.toHaveBeenCalled();
  });

  it("a server deletion outside the vault index goes to the trash (recoverable), not a permanent remove", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".obsidian/snippets/u.css");
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: ".obsidian/snippets/u.css", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.adapter.trashSystem).toHaveBeenCalledWith(".obsidian/snippets/u.css");
    expect(vault.adapter.remove).not.toHaveBeenCalled();
  });

  it("... into the vault's own trash when there's no system trash", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".obsidian/snippets/u.css");
    vault.adapter.trashSystem.mockImplementation(async () => false);
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: ".obsidian/snippets/u.css", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.adapter.trashLocal).toHaveBeenCalledWith(".obsidian/snippets/u.css");
  });
});

describe("SyncClient -- twelfth review", () => {
  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = globalThis;
  });

  it("a retried download batch doesn't write the same mid-sync-deleted file's copy twice", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    const vault = fakeVault();
    const deletedFiles: Record<string, number> = {};
    const content = new TextEncoder().encode("server").buffer;
    const hash = await sha256(content);
    let attempt = 0;
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "A.md", modified_at_ms: 1, size_bytes: content.byteLength, content_hash: hash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        deletedFiles["A.md"] = 999;
        await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: hash });
        if (++attempt === 1) throw new Error("stream dropped after A.md");
        return { downloadedCount: 1, failedPaths: [] };
      }),
    });
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, hashStore());

    await client.sync();

    const copies = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0])).filter((p) => p.includes(".sync-conflict-"));
    expect(copies).toHaveLength(1);
  });

  it("a refused tombstone that carried only its deleted version (no merge base) is reported too", async () => {
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [], conflicts: ["x.md"] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), { "x.md": 5 }, hashStore());
    client.tombstoneVersions = { "x.md": { mtime: 1, size: 1, hash: "h-deleted", stamp: 5 } };

    await client.sync();

    expect([...client.rejectedDeletions]).toEqual(["x.md"]);
  });

  it("a server deletion of a plugin's files removes them outright (plugin state -- not into the user's trash)", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async (p: string) => p === ".obsidian/plugins/x/main.js");
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore(), async () => {}, { syncPlugins: true });

    await client.applyPushedFileChange({ path: ".obsidian/plugins/x/main.js", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.adapter.remove).toHaveBeenCalledWith(".obsidian/plugins/x/main.js");
    expect(vault.adapter.trashSystem).not.toHaveBeenCalled();
  });
});

describe("SyncClient -- thirteenth review", () => {
  it("once the vault is indexed, an unindexed file on disk that the server deleted goes to the trash (not a stuck cursor)", async () => {
    const vault = fakeVault();
    vault.adapter.exists.mockImplementation(async (p: string) => p === "odd/name.md");
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "odd/name.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true }], latestChangeId: 9 })),
    });
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore());
    client.vaultIndexReady = true;

    await client.sync();

    expect(vault.adapter.trashSystem).toHaveBeenCalledWith("odd/name.md");
    expect(client.newSyncedChangeId).toBe(9);
  });

  it("a config file removed locally goes out with its last scanned version as local_hash", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("body { }").buffer;
    const hash = await sha256(content);
    let present = true;
    vault.adapter.list.mockImplementation(async (dir: string) =>
      dir === ".obsidian/plugins" ? { files: [], folders: present ? [".obsidian/plugins/x"] : [] } : dir === ".obsidian/plugins/x" && present ? { files: [".obsidian/plugins/x/main.js"], folders: [] } : { files: [], folders: [] }
    );
    vault.adapter.exists.mockImplementation(async (p: string) => present && [".obsidian/plugins", ".obsidian/plugins/x", ".obsidian/plugins/x/main.js"].includes(p));
    vault.adapter.stat.mockImplementation(async () => ({ mtime: 7, size: content.byteLength, ctime: 0, type: "file" }));
    vault.adapter.readBinary.mockImplementation(async () => content);
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    const deletedFiles: Record<string, number> = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), vault, fakeFileManager(), deletedFiles, hashStore(), async () => {}, { syncPlugins: true });

    await client.sync(); // scanned: main.js at `hash`
    present = false;
    await client.sync(); // gone: tombstoned

    const sent = (delta.mock.calls[1] as unknown as [string, Array<{ path: string; is_deleted: boolean; local_hash?: string }>])[1];
    expect(sent.find((f) => f.path === ".obsidian/plugins/x/main.js")).toMatchObject({ is_deleted: true, local_hash: hash });
  });

  it("under E2EE, a downloaded file's cache entry gets its wire hash too (a later delete can name that version)", async () => {
    const vault = fakeVault();
    const content = new TextEncoder().encode("theirs").buffer;
    const written = makeFile("d.md", content);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "d.md" ? written : null));
    const cache = { ...fakeHashCache(), getMany: vi.fn(async () => new Map()), setMany: vi.fn(), delete: vi.fn(), deletePrefix: vi.fn() };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore(), async () => {}, { e2eePassword: "pw", hashCache: cache });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const c = client as any;
    const key = await c.getE2eeKey();
    const encrypted = await c.encryptData(content, key);
    const wire = await sha256(encrypted);
    c.transport.downloadBatch = vi.fn(async (_v: string, paths: string[], onFile: (f: unknown) => Promise<boolean>) => {
      await onFile({ path: paths[0], mtimeMs: 1, data: encrypted, contentHash: wire });
      return { downloadedCount: 1, failedPaths: [] };
    });

    await client.applyPushedFileChange({ path: "d.md", modified_at_ms: 1, size_bytes: encrypted.byteLength, content_hash: wire, is_deleted: false });

    const fp = await c.currentKeyFingerprint();
    expect(cache.set).toHaveBeenCalledWith(written, await sha256(content), { hash: wire, size: encrypted.byteLength, keyFingerprint: fp });
  });
});

describe("SyncClient -- fourteenth review", () => {
  it("a merge base or server hash written under another key isn't sent as a tombstone's base_hash", async () => {
    // (lastSyncedHashStore.getServerHashes filters it -- see lastSyncedHashStore.test.ts; here the
    // fake store returns nothing for such a record.)
    const delta = vi.fn(async () => ({ needUpload: [], needDownload: [] }));
    const store = hashStore();
    store.getServerHashes.mockImplementation(async () => new Map());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(fakeTransport({ delta: delta as any }), fakeVault(), fakeFileManager(), { "x.md": 5 }, store);
    await client.sync();
    const sent = (delta.mock.calls[0] as unknown as [string, Array<{ path: string; base_hash?: string }>])[1];
    expect(sent.find((f) => f.path === "x.md")?.base_hash).toBe("");
  });

  it("with permanent delete as the trash setting, a server deletion of a file nothing is known about keeps a copy first", async () => {
    const vault = fakeVault() as ReturnType<typeof fakeVault> & { getConfig?: (k: string) => unknown };
    vault.getConfig = (k: string) => (k === "trashOption" ? "none" : undefined);
    const local = new TextEncoder().encode("just made here").buffer;
    const file = makeFile("X.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "X.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: "X.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written.filter((p) => p.includes(".sync-conflict-"))).toHaveLength(1);
  });

  it("with permanent delete, no copy when the local file is a version in the path's server history (it was already in sync)", async () => {
    const vault = fakeVault() as ReturnType<typeof fakeVault> & { getConfig?: (k: string) => unknown };
    vault.getConfig = (k: string) => (k === "trashOption" ? "none" : undefined);
    const local = new TextEncoder().encode("synced before bases were recorded").buffer;
    const file = makeFile("X.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "X.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const transport = fakeTransport();
    const h = await sha256(local);
    vi.mocked(transport.getHistory).mockImplementation(async () => [{ history_id: 1, content_hash: "older", deleted: false }, { history_id: 2, content_hash: h, deleted: false }] as never);
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: "X.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.createBinary).not.toHaveBeenCalled();
  });

  it("with permanent delete, still a copy when the local file matches no live version in the history (only a deleted marker)", async () => {
    const vault = fakeVault() as ReturnType<typeof fakeVault> & { getConfig?: (k: string) => unknown };
    vault.getConfig = (k: string) => (k === "trashOption" ? "none" : undefined);
    const local = new TextEncoder().encode("made here, never uploaded").buffer;
    const file = makeFile("X.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "X.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const transport = fakeTransport();
    const h = await sha256(local);
    vi.mocked(transport.getHistory).mockImplementation(async () => [{ history_id: 1, content_hash: "another", deleted: false }, { history_id: 2, content_hash: h, deleted: true }] as never);
    const client = makeClient(transport, vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: "X.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    const written = [...vault.createBinary.mock.calls, ...vault.adapter.writeBinary.mock.calls].map((c) => String(c[0]));
    expect(written.filter((p) => p.includes(".sync-conflict-"))).toHaveLength(1);
  });

  it("with a trash that keeps files, still no copy for an unknown file", async () => {
    const vault = fakeVault() as ReturnType<typeof fakeVault> & { getConfig?: (k: string) => unknown };
    vault.getConfig = (k: string) => (k === "trashOption" ? "local" : undefined);
    const local = new TextEncoder().encode("?").buffer;
    const file = makeFile("X.md", local);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "X.md" ? file : null));
    vault.readBinary.mockImplementation(async () => local);
    vault.adapter.readBinary.mockImplementation(async () => local);
    const client = makeClient(fakeTransport(), vault, fakeFileManager(), {}, hashStore());

    await client.applyPushedFileChange({ path: "X.md", modified_at_ms: 1, size_bytes: 0, content_hash: "", is_deleted: true });

    expect(vault.createBinary).not.toHaveBeenCalled();
  });
});

describe("SyncClient -- fifteenth review", () => {
  it("a delete made during the pre-merge backup leaves one copy (the remote one), not two", async () => {
    const base = "line1\nline2\nline3";
    const local = "line1\nlocal-line2\nline3";
    const remote = "line1\nremote-line2\nline3";
    const enc = (t: string): ArrayBuffer => new TextEncoder().encode(t).buffer;
    const baseHash = await sha256(enc(base));
    const remoteData = enc(remote);
    const remoteHash = await sha256(remoteData);
    const vault = fakeVault();
    const file = makeFile("note.md", enc(local));
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "note.md" ? file : null));
    vault.readBinary.mockImplementation(async () => enc(local));
    vault.adapter.readBinary.mockImplementation(async () => enc(local));
    const deletedFiles: Record<string, number> = {};
    let writes = 0;
    vault.createBinary.mockImplementation(async () => {
      if (++writes === 1) {
        deletedFiles["note.md"] = 999; // the user deletes it while its backup is written
        await new Promise((r) => setTimeout(r, 5)); // so the next copy gets another (ms-stamped) name
      }
    });
    const store = hashStore();
    store.get.mockImplementation(async () => baseHash);
    const transport = fakeTransport({
      delta: vi.fn(async () => ({ needUpload: [], needDownload: [{ path: "note.md", modified_at_ms: 9, size_bytes: remoteData.byteLength, content_hash: remoteHash, is_deleted: false }] })),
      downloadBatch: vi.fn(async (_v, paths, onFile) => {
        const ok = await onFile({ path: paths[0], mtimeMs: 9, data: remoteData, contentHash: remoteHash });
        return { downloadedCount: ok ? 1 : 0, failedPaths: [] };
      }),
    });
    vi.mocked(transport.getHistory).mockImplementation(async () => [{ history_id: 3, content_hash: baseHash, deleted: false }] as never);
    vi.mocked(transport.downloadHistoryVersion).mockImplementation(async () => ({ data: enc(base), path: "note.md", contentHash: baseHash }) as never);
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, store);

    await client.sync();

    // What's left on disk, in call order (two copies can share a millisecond-stamped name).
    const events = [
      ...vault.createBinary.mock.calls.map((c, i) => ({ order: vault.createBinary.mock.invocationCallOrder[i], op: "add", path: String(c[0]) })),
      ...vault.adapter.remove.mock.calls.map((c, i) => ({ order: vault.adapter.remove.mock.invocationCallOrder[i], op: "rm", path: String(c[0]) })),
    ].sort((x, y) => x.order - y.order);
    const left = new Set<string>();
    for (const e of events) {
      if (e.op === "add") left.add(e.path);
      else left.delete(e.path);
    }
    expect([...left].filter((p) => p.includes(".sync-conflict-"))).toHaveLength(1);
  });
});

describe("SyncClient -- E2EE: a merged file deleted before the next scan", () => {
  it("its tombstone names the uploaded version through the merge base (its cache entry needs no wire hash)", async () => {
    // A clean merge reaches the server only by an upload, and the upload's ack records the
    // merge base (the uploaded wire hash) -- the base_hash a later tombstone carries.
    const store = new LastSyncedHashStore();
    await store.init("e2ee-merged-delete-probe");
    const merged = new TextEncoder().encode("merged text").buffer;
    const vault = fakeVault();
    const file = makeFile("m.md", merged);
    vault.getFiles.mockReturnValue([file]);
    vault.getAbstractFileByPath.mockImplementation((p: string) => (p === "m.md" ? file : null));
    vault.readBinary.mockImplementation(async () => merged);
    vault.adapter.exists.mockImplementation(async (p: string) => p === "m.md");
    vault.adapter.readBinary.mockImplementation(async () => merged);
    let uploadedHash = "";
    let phase = 1;
    const delta = vi.fn(async () => (phase === 1 ? { needUpload: ["m.md"], needDownload: [] } : { needUpload: [], needDownload: [] }));
    const transport = fakeTransport({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delta: delta as any,
      uploadBatch: vi.fn(async (_v, files, onAck) => {
        for (const f of files) {
          uploadedHash = f.contentHash;
          onAck({ path: f.path, ok: true, error: "" });
        }
      }),
    });
    const deletedFiles: Record<string, number> = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client = makeClient(transport, vault, fakeFileManager(), deletedFiles, store as any, async () => {}, { e2eePassword: "pw" });

    await client.sync(); // the merged file is uploaded
    expect(uploadedHash).not.toBe("");

    // Deleted before any scan: its cache entry (written at the merge) has the plain hash only.
    vault.getFiles.mockReturnValue([]);
    vault.getAbstractFileByPath.mockImplementation(() => null);
    deletedFiles["m.md"] = 77;
    client.tombstoneVersions = { "m.md": { mtime: 1, size: 1, hash: "plain-only", stamp: 77 } };
    phase = 2;
    await client.sync();

    const sent = (delta.mock.calls[1] as unknown as [string, Array<{ path: string; is_deleted: boolean; base_hash?: string; local_hash?: string }>])[1];
    const t = sent.find((f) => f.path === "m.md");
    expect(t).toMatchObject({ is_deleted: true, base_hash: uploadedHash });
    expect(t?.local_hash).toBeUndefined();
  });
});

describe("SyncClient -- paths the server can't store", () => {
  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = globalThis;
  });

  it("collects the server's rejectedPaths into unstorablePaths, reset per sync() and kept across retried attempts", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = { setTimeout: (fn: () => void) => (fn(), 0) };
    let attempt = 0;
    const transport = fakeTransport({
      delta: vi.fn(async () => {
        attempt++;
        if (attempt === 1) return { needUpload: [], needDownload: [], rejectedPaths: ["a .md "] };
        return { needUpload: [], needDownload: [], rejectedPaths: ["b .md "] };
      }),
    });
    const store = hashStore();
    let failOnce = true;
    store.setMany.mockImplementation(() => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient"); // attempt 1 fails after its Delta -> retried
      }
    });
    const vault = fakeVault();
    const a = new TextEncoder().encode("a").buffer;
    vault.getFiles.mockReturnValue([makeFile("in-sync.md", a)]);
    vault.readBinary.mockImplementation(async () => a);
    const client = makeClient(transport, vault, fakeFileManager(), {}, store);

    await client.sync();
    expect([...client.unstorablePaths].sort()).toEqual(["a .md ", "b .md "]);

    await client.sync(); // a new sync() starts over
    expect([...client.unstorablePaths]).toEqual(["b .md "]);
  });
});
