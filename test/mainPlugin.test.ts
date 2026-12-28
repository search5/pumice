import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileSystemAdapter, TFile, TFolder } from "obsidian";
import { noticeMessages } from "./obsidianTestStub";
import { getDefaultSettings } from "../src/settings";
import type { PushedFileChangeMeta } from "../src/wsTransport";

// Drives the real SyncPlugin (src/main.ts) through syncNow()/applyPushedChange()/handleLocalRename()
// to cover the wiring the pure-policy tests (pushQueuePolicy.test.ts, untitledRename.test.ts) can't:
// that `reconciled` is set from client.sync() actually returning, and that the deferred
// Untitled-rename re-check really runs when a sync ends. SyncClient is faked; UI modules main.ts
// imports (settings tab, modals) are stubbed out since none of these paths touch them.
vi.mock("../src/syncClient", () => ({ SyncClient: vi.fn() }));
vi.mock("../src/settingsTab", () => ({ SyncSettingTab: class {} }));
vi.mock("../src/publishModal", () => ({ PublishModal: class {} }));
vi.mock("../src/sharedSitePickerModal", () => ({ SharedSitePickerModal: class {} }));
vi.mock("../src/syncHistoryModal", () => ({ SyncHistoryModal: class {} }));
vi.mock("../src/syncDiagnosticsModal", () => ({ SyncDiagnosticsModal: class {} }));

const { SyncClient } = await import("../src/syncClient");
const { default: SyncPlugin } = await import("../src/main");

interface FakeClient {
  sync: ReturnType<typeof vi.fn>;
  applyPushedFileChange: ReturnType<typeof vi.fn>;
  deltaCompleted: boolean;
  failedDownloadPaths: Set<string>;
  skippedDownloadCount: number;
  syncedChangeId?: number;
  newSyncedChangeId?: number;
  syncedChangeStamp?: number;
  newSyncedChangeStamp?: number;
  rejectedDeletions: Set<string>;
  adoptedServerPaths: Set<string>;
  unstorablePaths: Set<string>;
}

// Same semantics as LastSyncedHashStore's get/set/delete/deletePrefix (see lastSyncedHashStore.test.ts).
function fakeHashStore(hashes: Record<string, string>) {
  return {
    get: vi.fn(async (p: string) => hashes[p] ?? null),
    set: vi.fn((p: string, h: string) => {
      hashes[p] = h;
    }),
    delete: vi.fn((p: string) => {
      delete hashes[p];
    }),
    close: vi.fn(),
    importLegacy: vi.fn(async () => 0),
    deletePrefix: vi.fn((prefix: string) => {
      for (const k of Object.keys(hashes)) if (k.startsWith(prefix)) delete hashes[k];
    }),
  };
}

const push = (path: string, isDeleted = false): PushedFileChangeMeta =>
  ({ path, modifiedAtMs: 1, sizeBytes: 0, contentHash: "", isDeleted }) as PushedFileChangeMeta;

// Lets pending promise chains (void-ed recheck, the next drained push, follow-up syncs) settle.
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

let client: FakeClient;
let hashes: Record<string, string>;
let existing: Set<string>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makePlugin(): any {
  const app = {
    vault: {
      adapter: new FileSystemAdapter(),
      getAbstractFileByPath: vi.fn((p: string) => (existing.has(p) ? { path: p } : null)),
      getName: () => "vault",
      configDir: ".obsidian",
      getFiles: () => [] as Array<{ path: string }>,
    },
    fileManager: {},
    workspace: { iterateAllLeaves: () => {}, onLayoutReady: (cb: () => void) => cb() },
    // loadSettings() reads the E2EE password / token from here (tokenStore.ts).
    secretStorage: { getSecret: () => null, setSecret: () => {} },
    // tokenStore.ts keeps the sync token per vault here.
    loadLocalStorage: () => null,
    saveLocalStorage: () => {},
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const plugin: any = new SyncPlugin(app as any, { id: "pumice", dir: ".obsidian/plugins/pumice" } as any);
  plugin.settings = getDefaultSettings(".obsidian");
  plugin.hasStoredToken = true;
  plugin.settingTab = { update: () => {} };
  plugin.syncDiagnosticsLog = { log: () => {} };
  plugin.lastSyncedHashStore = fakeHashStore(hashes);
  plugin.contentHashCache = { delete: vi.fn(), deletePrefix: vi.fn(), close: vi.fn(), getMany: vi.fn(async () => new Map()) };
  plugin.getToken = vi.fn(async () => "token");
  plugin.getTransport = vi.fn(async () => ({}));
  return plugin;
}

beforeEach(() => {
  hashes = {};
  existing = new Set();
  client = {
    sync: vi.fn(async () => ({ uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] })),
    applyPushedFileChange: vi.fn(async () => {}),
    deltaCompleted: false,
    failedDownloadPaths: new Set<string>(),
    skippedDownloadCount: 0,
    rejectedDeletions: new Set<string>(),
    adoptedServerPaths: new Set<string>(),
    unstorablePaths: new Set<string>(),
  };
  noticeMessages.length = 0;
  vi.mocked(SyncClient).mockImplementation(function () {
    return client;
  } as unknown as typeof SyncClient);
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SyncPlugin.syncNow -- what happens to pushes queued before the sync", () => {
  it("drops them once the Delta completed, even if some files then failed (result.failed > 0)", async () => {
    const plugin = makePlugin();
    plugin.pendingPushes.set("x.md", push("x.md", true));
    client.sync.mockResolvedValueOnce({ uploaded: 1, downloaded: 0, deleted: 0, failed: 1, updatedPluginIds: [] });

    await plugin.syncNow(true);
    await flush();

    // A stale "x.md deleted" push must not be replayed over what the Delta reconciled.
    expect(client.applyPushedFileChange).not.toHaveBeenCalled();
    expect(plugin.pendingPushes.size).toBe(0);
    expect(client.sync).toHaveBeenCalledTimes(1);
  });

  it("replays them when client.sync() threw -- nothing was reconciled", async () => {
    const plugin = makePlugin();
    plugin.pendingPushes.set("x.md", push("x.md"));
    client.sync.mockRejectedValueOnce(new Error("network"));

    await plugin.syncNow(true);
    await flush();

    expect(client.applyPushedFileChange).toHaveBeenCalledWith(expect.objectContaining({ path: "x.md" }));
  });

  it("keeps and replays them when syncNow returned before syncing (no token)", async () => {
    const plugin = makePlugin();
    plugin.pendingPushes.set("x.md", push("x.md"));
    // syncNow's own token read finds none; by the time the drained push asks, one is back.
    plugin.getToken.mockResolvedValueOnce("").mockResolvedValue("token");

    await plugin.syncNow(true);
    await flush();

    expect(client.sync).not.toHaveBeenCalled();
    expect(client.applyPushedFileChange).toHaveBeenCalledWith(expect.objectContaining({ path: "x.md" }));
  });

  it("runs one follow-up full sync, not a replay, for pushes that arrived during the sync", async () => {
    const plugin = makePlugin();
    client.sync.mockImplementationOnce(async () => {
      await plugin.applyPushedChange(push("late.md", true)); // queued: isSyncing
      return { uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] };
    });

    await plugin.syncNow(true);
    await flush();

    expect(client.sync).toHaveBeenCalledTimes(2);
    expect(client.applyPushedFileChange).not.toHaveBeenCalled();
  });
});

describe("SyncPlugin -- local deletes and renames (the server decides, conditionally)", () => {
  const ok = { uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] };
  const fileAt = (path: string) => {
    const f = new TFile();
    f.path = path;
    return f;
  };
  const folderAt = (path: string, children: Array<TFile | TFolder> = []) => {
    const f = new TFolder();
    f.path = path;
    f.children = children;
    return f;
  };

  const statFile = (path: string, mtime: number, size: number) => {
    const f = fileAt(path);
    (f as unknown as { stat: unknown }).stat = { mtime, size, ctime: 0 };
    return f;
  };

  it("a delete records the deleted version's hash with its tombstone -- the cache entry for exactly that file (path, mtime, size)", async () => {
    const plugin = makePlugin();
    plugin.contentHashCache.getMany = vi.fn(async () => new Map([["a.md", { mtime: 5, size: 3, hash: "h-a" }]]));
    plugin.handleLocalDelete(statFile("a.md", 5, 3));
    await flush();
    expect(plugin.tombstoneVersions["a.md"]).toMatchObject({ hash: "h-a" });
  });

  it("a rename records the version under the old path (the file is the same, at its new path)", async () => {
    const plugin = makePlugin();
    plugin.contentHashCache.getMany = vi.fn(async (paths: string[]) => new Map(paths.includes("old.md") ? [["old.md", { mtime: 7, size: 2, hash: "h-old" }]] : []));
    plugin.handleLocalRename("new.md", "old.md", statFile("new.md", 7, 2));
    await flush();
    expect(plugin.tombstoneVersions["old.md"]).toMatchObject({ hash: "h-old" });
  });

  it("no version recorded from a cache entry for another mtime or size (a different file version)", async () => {
    const plugin = makePlugin();
    plugin.contentHashCache.getMany = vi.fn(async () => new Map([["a.md", { mtime: 4, size: 3, hash: "stale" }]]));
    plugin.readLegacyHashCache = vi.fn(async () => new Map());
    plugin.handleLocalDelete(statFile("a.md", 5, 3));
    await flush();
    expect(plugin.tombstoneVersions["a.md"]).toBeUndefined();
  });

  it("falls back to the pre-0.0.39 shared cache, under the same exact-version rule (right after the upgrade)", async () => {
    const plugin = makePlugin();
    plugin.readLegacyHashCache = vi.fn(async () => new Map([["a.md", { mtime: 5, size: 3, hash: "h-legacy" }]]));
    plugin.handleLocalDelete(statFile("a.md", 5, 3));
    await flush();
    expect(plugin.tombstoneVersions["a.md"]).toMatchObject({ hash: "h-legacy" });
  });

  it("hands the recorded versions to the client and persists them (only for pending tombstones)", async () => {
    const plugin = makePlugin();
    let saved: Record<string, unknown> = {};
    plugin.saveData = vi.fn(async (d: Record<string, unknown>) => {
      saved = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
    });
    plugin.deletedFiles = { "a.md": 1 };
    plugin.tombstoneVersions = { "a.md": { mtime: 1, size: 1, hash: "h" }, "gone.md": { mtime: 1, size: 1, hash: "x" } };
    let handed: unknown;
    client.sync.mockImplementationOnce(async () => {
      handed = (client as unknown as { tombstoneVersions: unknown }).tombstoneVersions;
      return ok;
    });
    await plugin.syncNow(true);
    await flush();
    expect(handed).toMatchObject({ "a.md": { mtime: 1, size: 1, hash: "h" } });
    expect(Object.keys(saved.tombstoneVersions as object)).toEqual(["a.md"]);
  });

  it("a folder delete looks its files' versions up in one go and saves once", async () => {
    const plugin = makePlugin();
    const save = vi.fn(async () => {});
    plugin.saveData = save;
    plugin.contentHashCache.getMany = vi.fn(async (paths: string[]) => new Map(paths.map((p) => [p, { mtime: 1, size: 1, hash: `h-${p}` }])));
    plugin.handleLocalDelete(folderAt("F", [statFile("F/a.md", 1, 1), statFile("F/b.md", 1, 1), statFile("F/c.md", 1, 1)]));
    await flush();
    expect(plugin.contentHashCache.getMany).toHaveBeenCalledTimes(1);
    expect(save.mock.calls.length).toBeLessThanOrEqual(2); // the tombstones, then their versions
    expect(Object.keys(plugin.tombstoneVersions).sort()).toEqual(["F/a.md", "F/b.md", "F/c.md"]);
  });

  it("each recorded version is tied to its tombstone", async () => {
    const plugin = makePlugin();
    plugin.contentHashCache.getMany = vi.fn(async () => new Map([["a.md", { mtime: 5, size: 3, hash: "h-a" }]]));
    plugin.handleLocalDelete(statFile("a.md", 5, 3));
    await flush();
    expect(plugin.tombstoneVersions["a.md"].stamp).toBe(plugin.deletedFiles["a.md"]);
  });

  it("a delete or rename tombstones the old path at once -- nothing is held back any more", () => {
    const plugin = makePlugin();
    plugin.handleLocalDelete(fileAt("a.md"));
    plugin.handleLocalRename("new.md", "old.md");
    expect(plugin.deletedFiles["a.md"]).toBeTypeOf("number");
    expect(plugin.deletedFiles["old.md"]).toBeTypeOf("number");
    expect(plugin.deletedFiles["new.md"]).toBeUndefined();
  });

  it("a folder's files are tombstoned (without relying on per-file events), the folder itself isn't -- the server doesn't track folders", () => {
    const plugin = makePlugin();
    plugin.handleLocalDelete(folderAt("A", [fileAt("A/x.md"), folderAt("A/B", [fileAt("A/B/y.md")])]));
    plugin.handleLocalRename("New", "Old", folderAt("New", [fileAt("New/z.md")]));
    expect(Object.keys(plugin.deletedFiles).sort()).toEqual(["A/B/y.md", "A/x.md", "Old/z.md"]);
  });

  it("a folder rename skips children that don't carry the new path yet (no garbled tombstone, no wrong one cleared)", () => {
    const plugin = makePlugin();
    plugin.deletedFiles["A/x.md"] = 5;
    plugin.handleLocalRename("Longer", "A", folderAt("Longer", [fileAt("A/x.md")]));
    expect(plugin.deletedFiles).toEqual({ "A/x.md": 5 });
  });

  it("a folder delete re-stamps a child's existing tombstone (a mid-sync delete must differ from the one the Delta sent)", () => {
    const plugin = makePlugin();
    plugin.deletedFiles["X/a.md"] = 5;
    plugin.handleLocalDelete(folderAt("X", [fileAt("X/a.md")]));
    expect(plugin.deletedFiles["X/a.md"]).toBeGreaterThan(5);
  });

  it("hands the client its last synced change id, and keeps (and persists) the new one it reports", async () => {
    const plugin = makePlugin();
    let saved: Record<string, unknown> = {};
    plugin.saveData = vi.fn(async (d: Record<string, unknown>) => {
      saved = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
    });
    plugin.syncedChangeId = 10;
    plugin.syncedChangeStamp = 1010;
    plugin.cursorScope = plugin.cursorScopeNow(); // the cursor is for what's synced now
    let handed: [number | undefined, number | undefined] = [undefined, undefined];
    client.sync.mockImplementationOnce(async () => {
      handed = [client.syncedChangeId, client.syncedChangeStamp];
      client.newSyncedChangeId = 25;
      client.newSyncedChangeStamp = 2525;
      return ok;
    });

    await plugin.syncNow(true);
    await flush();

    expect(handed).toEqual([10, 1010]);
    expect(plugin.syncedChangeId).toBe(25);
    expect(saved.syncedChangeId).toBe(25);
    expect(saved.syncedChangeStamp).toBe(2525);
  });

  it("loads the persisted change id", async () => {
    const plugin = makePlugin();
    plugin.loadData = vi.fn(async () => ({ syncedChangeId: 33, syncedChangeStamp: 3333 }));
    await plugin.loadSettings();
    expect(plugin.syncedChangeId).toBe(33);
    expect(plugin.syncedChangeStamp).toBe(3333);
  });

  it("before the first sync after the upgrade, imports this vault's merge bases from the old shared store -- once", async () => {
    const plugin = makePlugin();
    const importLegacy = vi.fn(async () => 1);
    plugin.lastSyncedHashStore.importLegacy = importLegacy;
    plugin.app.vault.getFiles = () => [{ path: "a.md" }];
    plugin.deletedFiles["gone.md"] = 1;
    let importedBeforeSync = false;
    client.sync.mockImplementation(async () => {
      importedBeforeSync = importLegacy.mock.calls.length === 1;
      return ok;
    });

    await plugin.syncNow(true);
    await plugin.syncNow(true);

    expect(importedBeforeSync).toBe(true);
    expect(importLegacy).toHaveBeenCalledTimes(1);
    const [name, keep] = importLegacy.mock.calls[0] as unknown as [string, (p: string) => boolean];
    expect(name).toBe("pumice-last-synced-hash");
    expect([keep("a.md"), keep("gone.md"), keep("elsewhere.md")]).toEqual([true, true, false]);
    // Notes in dot folders (outside the index) can have merge bases too.
    expect(keep(".stversions/a.md")).toBe(true);
    // Config-dir files aren't in vault.getFiles() but have merge bases too.
    expect(keep(".obsidian/community-plugins.json")).toBe(true);
  });

  it("imports before applying a push too -- a catch-up push can arrive before the first full sync", async () => {
    const plugin = makePlugin();
    const importLegacy = vi.fn(async () => 0);
    plugin.lastSyncedHashStore.importLegacy = importLegacy;
    let importedFirst = false;
    client.applyPushedFileChange.mockImplementationOnce(async () => {
      importedFirst = importLegacy.mock.calls.length === 1;
    });

    await plugin.applyPushedChange(push("a.md"));

    expect(importedFirst).toBe(true);
  });

  it("doesn't log an unusable store as \"Imported -1 merge base(s)\"", async () => {
    const plugin = makePlugin();
    const logged: string[] = [];
    plugin.syncDiagnosticsLog = { log: (_level: string, m: string) => logged.push(m) };
    plugin.lastSyncedHashStore.importLegacy = vi.fn(async () => -1);

    await plugin.syncNow(true);

    expect(logged.some((m) => m.includes("-1"))).toBe(false);
    expect(logged.some((m) => m.includes("retr"))).toBe(true);
  });

  it("if the store couldn't be opened (-1), tries once per session -- not on every sync -- and again after a restart", async () => {
    const plugin = makePlugin();
    const importLegacy = vi.fn(async () => -1);
    plugin.lastSyncedHashStore.importLegacy = importLegacy;
    let saved: Record<string, unknown> = {};
    plugin.saveData = vi.fn(async (d: Record<string, unknown>) => {
      saved = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
    });

    await plugin.syncNow(true);
    await plugin.syncNow(true);

    expect(importLegacy).toHaveBeenCalledTimes(1);
    expect(saved.legacyMergeBasesImported).not.toBe(true); // a restart tries again
  });

  it("the refused-deletes notice leaves out files whose restoring download failed", async () => {
    const plugin = makePlugin();
    client.sync.mockImplementationOnce(async () => {
      client.rejectedDeletions = new Set(["ok.md", "stuck.md"]);
      client.adoptedServerPaths = new Set(["ok.md", "stuck.md"]);
      existing.add("ok.md");
      existing.add("stuck.md");
      client.failedDownloadPaths = new Set(["stuck.md"]);
      return ok;
    });

    await plugin.syncNow(true);
    await flush();

    const notice = noticeMessages.find((m) => m.includes("ok.md"));
    expect(notice).toBeDefined();
    expect(notice).not.toContain("stuck.md");
  });

  it("loading writes the plugin data once, after every field was read (never a half-loaded state)", async () => {
    const plugin = makePlugin();
    const saves: Array<Record<string, unknown>> = [];
    plugin.saveData = vi.fn(async (d: Record<string, unknown>) => {
      saves.push(JSON.parse(JSON.stringify(d)) as Record<string, unknown>);
    });
    plugin.loadData = vi.fn(async () => ({ lastKnownChangeId: 77, lastKnownPluginPaths: { ".obsidian/plugins/x/main.js": 1 } })); // no storeId yet

    await plugin.loadSettings();

    expect(saves.length).toBeGreaterThan(0);
    for (const d of saves) {
      expect(d.lastKnownChangeId).toBe(77);
      expect(d.lastKnownPluginPaths).toEqual({ ".obsidian/plugins/x/main.js": 1 });
    }
  });

  it("the refused-deletes notice names only files that are actually there now (restored), not ones a retried attempt never wrote", async () => {
    const plugin = makePlugin();
    client.sync.mockImplementationOnce(async () => {
      client.rejectedDeletions = new Set(["back.md", "never-written.md"]);
      client.adoptedServerPaths = new Set(["back.md"]);
      return ok;
    });
    existing.add("back.md");

    await plugin.syncNow(true);
    await flush();

    const notice = noticeMessages.find((m) => m.includes("back.md"));
    expect(notice).toBeDefined();
    expect(notice).not.toContain("never-written.md");
  });

  it("imports the old merge bases only once the vault is indexed (layout ready) -- a push can come in before that", async () => {
    const plugin = makePlugin();
    let ready: () => void = () => {};
    plugin.app.workspace.onLayoutReady = (cb: () => void) => {
      ready = cb;
    };
    const importLegacy = vi.fn(async () => 0);
    plugin.lastSyncedHashStore.importLegacy = importLegacy;

    const applying = plugin.applyPushedChange(push("a.md"));
    await flush();
    expect(importLegacy).not.toHaveBeenCalled();

    ready();
    await applying;
    expect(importLegacy).toHaveBeenCalledTimes(1);
  });

  it("the refused-deletes notice leaves out a path whose file there now isn't the server's version (re-created mid-sync)", async () => {
    const plugin = makePlugin();
    client.sync.mockImplementationOnce(async () => {
      client.rejectedDeletions = new Set(["mine-now.md"]);
      client.adoptedServerPaths = new Set();
      return ok;
    });
    existing.add("mine-now.md");

    await plugin.syncNow(true);
    await flush();

    expect(noticeMessages.some((m) => m.includes("mine-now.md"))).toBe(false);
  });

  it("starts the synced change cursor over when what it covers changes (server, vault, or what's synced)", async () => {
    // It means "this device saw every version up to N" -- of one server's vault, for the paths it
    // syncs. Un-ignoring a path brings in versions it skipped.
    const plugin = makePlugin();
    plugin.syncedChangeId = 500;
    plugin.syncedChangeStamp = 9;
    const handed: Array<number | undefined> = [];
    client.sync.mockImplementation(async () => {
      handed.push(client.syncedChangeId);
      return ok;
    });

    await plugin.syncNow(true); // first sync with this version: scope unknown -> starts over
    plugin.syncedChangeId = 500;
    await plugin.syncNow(true); // same scope: kept
    plugin.settings.ignorePatterns = "";
    await plugin.syncNow(true); // what's synced changed
    plugin.syncedChangeId = 500;
    plugin.settings.serverHost = "elsewhere.example";
    await plugin.syncNow(true); // another server

    expect(handed).toEqual([0, 500, 0, 0]);
  });

  it("the cursor's scope also covers whose vault, which port/TLS, and which account", () => {
    const plugin = makePlugin();
    const base = plugin.cursorScopeNow();
    for (const [k, v] of [["sharedVaultOwner", "colleague"], ["serverPort", 9999], ["useTls", !plugin.settings.useTls], ["userName", "someone-else"]] as const) {
      const before = plugin.settings[k];
      plugin.settings[k] = v;
      expect(plugin.cursorScopeNow(), k).not.toBe(base);
      plugin.settings[k] = before;
    }
  });

  it("an old store it couldn't read (-2) is tried again next sync, and not marked imported", async () => {
    const plugin = makePlugin();
    const importLegacy = vi.fn(async () => -2);
    plugin.lastSyncedHashStore.importLegacy = importLegacy;
    await plugin.syncNow(true);
    await plugin.syncNow(true);
    expect(importLegacy).toHaveBeenCalledTimes(2);
    expect(plugin.legacyMergeBasesImported).toBe(false);
  });

  it("stops looking in the old shared hash cache once a full sync has filled this vault's own", async () => {
    const plugin = makePlugin();
    const readLegacy = vi.fn(async () => new Map());
    plugin.readLegacyHashCache = readLegacy;
    client.sync.mockImplementationOnce(async () => {
      client.deltaCompleted = true;
      return ok;
    });
    await plugin.syncNow(true);
    await flush();
    const f = new TFile();
    f.path = "a.md";
    (f as unknown as { stat: unknown }).stat = { mtime: 1, size: 1, ctime: 0 };
    plugin.handleLocalDelete(f);
    await flush();
    expect(readLegacy).not.toHaveBeenCalled();
  });

  it("drops the recorded versions of tombstones that are gone (not only in the saved data)", async () => {
    const plugin = makePlugin();
    plugin.deletedFiles = { "a.md": 1 };
    plugin.tombstoneVersions = { "a.md": { mtime: 1, size: 1, hash: "h", stamp: 1 }, "gone.md": { mtime: 1, size: 1, hash: "x", stamp: 2 } };
    await plugin.savePluginData();
    expect(Object.keys(plugin.tombstoneVersions)).toEqual(["a.md"]);
  });

  it("tells the client whether the vault is indexed yet, and keeps its config scan versions across restarts", async () => {
    const plugin = makePlugin();
    plugin.app.workspace.layoutReady = true;
    let saved: Record<string, unknown> = {};
    plugin.saveData = vi.fn(async (d: Record<string, unknown>) => {
      saved = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
    });
    let ready: unknown;
    client.sync.mockImplementationOnce(async () => {
      ready = (client as unknown as { vaultIndexReady: unknown }).vaultIndexReady;
      (client as unknown as { configScanVersions: unknown }).configScanVersions = { ".obsidian/x.css": { mtime: 1, size: 1, hash: "h" } };
      client.deltaCompleted = true; // adopted only from a Delta that ran
      return ok;
    });
    await plugin.syncNow(true);
    await flush();
    expect(ready).toBe(true);
    expect(saved.configScanVersions).toEqual({ ".obsidian/x.css": { mtime: 1, size: 1, hash: "h" } });
  });

  it("a sync waits for the deleted-version lookups still in flight (a delete right before it keeps its local_hash)", async () => {
    const plugin = makePlugin();
    let release: () => void = () => {};
    plugin.contentHashCache.getMany = vi.fn(
      () => new Promise<Map<string, unknown>>((r) => (release = () => r(new Map([["a.md", { mtime: 5, size: 3, hash: "h-a" }]]))))
    );
    const f = new TFile();
    f.path = "a.md";
    (f as unknown as { stat: unknown }).stat = { mtime: 5, size: 3, ctime: 0 };
    plugin.handleLocalDelete(f);
    let seen: unknown;
    client.sync.mockImplementationOnce(async () => {
      seen = plugin.tombstoneVersions["a.md"];
      return ok;
    });
    const syncing = plugin.syncNow(true);
    await flush();
    release();
    await syncing;
    expect(seen).toMatchObject({ hash: "h-a" });
  });

  it("gives up on an old store that keeps failing (-2) after 3 tries in a session", async () => {
    const plugin = makePlugin();
    const importLegacy = vi.fn(async () => -2);
    plugin.lastSyncedHashStore.importLegacy = importLegacy;
    for (let i = 0; i < 5; i++) await plugin.syncNow(true);
    expect(importLegacy).toHaveBeenCalledTimes(3);
  });

  it("a sync that fails before its Delta (a save error) leaves the persisted config scan versions alone", async () => {
    const plugin = makePlugin();
    const kept = { ".obsidian/x.css": { mtime: 1, size: 1, hash: "h" } };
    plugin.configScanVersions = kept;
    plugin.saveData = vi.fn(async () => {
      throw new Error("disk full");
    });
    (client as unknown as { configScanVersions: unknown }).configScanVersions = {};
    await plugin.syncNow(true).catch(() => {});
    await flush();
    expect(plugin.configScanVersions).toBe(kept);
  });

  it("a sync whose Delta never ran (it threw first) doesn't adopt the client's empty config scan versions", async () => {
    const plugin = makePlugin();
    plugin.cursorScope = plugin.cursorScopeNow();
    const kept = { ".obsidian/x.css": { mtime: 1, size: 1, hash: "h" } };
    plugin.configScanVersions = kept;
    client.sync.mockImplementationOnce(async () => {
      client.deltaCompleted = false;
      (client as unknown as { configScanVersions: unknown }).configScanVersions = {};
      throw new Error("offline");
    });
    await plugin.syncNow(true).catch(() => {});
    await flush();
    expect(plugin.configScanVersions).toBe(kept);
  });

  it("a version lookup that never settles can't hold the sync up (bounded wait)", async () => {
    const plugin = makePlugin();
    plugin.versionLookupTimeoutMs = 20;
    plugin.pendingVersionLookups.add(new Promise<void>(() => {}));
    await plugin.syncNow(true);
    expect(client.sync).toHaveBeenCalled();
  });

  it("the bounded wait's timer is cleared once the lookups are done (none left running per sync)", async () => {
    const plugin = makePlugin();
    const cleared: unknown[] = [];
    const realSet = window.setTimeout;
    const realClear = window.clearTimeout;
    const armed: unknown[] = [];
    (window as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void, ms: number) => {
      const id = realSet(fn, ms);
      if (ms === plugin.versionLookupTimeoutMs) armed.push(id);
      return id;
    };
    (window as unknown as { clearTimeout: unknown }).clearTimeout = (id: number) => {
      cleared.push(id);
      realClear(id);
    };
    try {
      await plugin.syncNow(true);
    } finally {
      (window as unknown as { setTimeout: unknown }).setTimeout = realSet;
      (window as unknown as { clearTimeout: unknown }).clearTimeout = realClear;
    }
    expect(armed).toHaveLength(1);
    expect(cleared).toContain(armed[0]);
  });

  it("a delete or rename of an ignored path gets no tombstone (it's never synced)", () => {
    const plugin = makePlugin();
    plugin.settings.ignorePatterns = "private";
    const f = new TFile();
    f.path = "private/a.md";
    plugin.handleLocalDelete(f);
    plugin.handleLocalRename("public/b.md", "private/b.md");
    expect(plugin.deletedFiles).toEqual({});
  });

  it("tells the user once about paths the server can't store, and again only when that set changes", async () => {
    const plugin = makePlugin();
    const logged: string[] = [];
    plugin.syncDiagnosticsLog = { log: (_level: string, m: string) => logged.push(m) };
    const syncWith = async (paths: string[]) => {
      client.sync.mockImplementationOnce(async () => {
        client.unstorablePaths = new Set(paths);
        return ok;
      });
      await plugin.syncNow(true);
      await flush();
    };
    const notices = () => noticeMessages.filter((m) => m.includes("a .md "));

    await syncWith(["a .md "]);
    expect(notices()).toHaveLength(1);
    expect(logged.some((m) => m.includes("a .md "))).toBe(true);

    await syncWith(["a .md "]); // same set: no repeat
    expect(notices()).toHaveLength(1);

    await syncWith(["a .md ", "b .md "]); // changed: once more
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toContain("b .md ");

    noticeMessages.length = 0;
    await syncWith([]);
    expect(noticeMessages.filter((m) => m.includes("Not synced") || m.includes("msg-paths-not-storable"))).toEqual([]);
  });

  it("tells the user (once) when the server refused deletes because another device changed those files", async () => {
    const plugin = makePlugin();
    client.sync.mockImplementationOnce(async () => {
      client.rejectedDeletions = new Set(["a.md", "b.md"]);
      client.adoptedServerPaths = new Set(["a.md", "b.md"]);
      return ok;
    });
    existing.add("a.md");
    existing.add("b.md");

    await plugin.syncNow(true);
    await flush();

    const relevant = noticeMessages.filter((m) => m.includes("a.md"));
    expect(relevant).toHaveLength(1);
    expect(relevant[0]).toContain("b.md");
  });
});

describe("SyncPlugin.storeScope -- per-vault IndexedDB names", () => {
  it("is the vault's appId when the app exposes one", () => {
    const plugin = makePlugin();
    plugin.app.appId = "a1b2c3";
    expect(plugin.storeScope()).toBe("a1b2c3");
  });

  it("without appId or a base path (mobile), uses an id kept in the plugin data", () => {
    const a = makePlugin();
    const b = makePlugin();
    a.storeId = "id-a";
    b.storeId = "id-b";
    expect(a.storeScope()).not.toBe(b.storeScope());
    expect(a.storeScope()).toContain("id-a");
  });

  it("without one, tells apart two vaults with the same name in different places", () => {
    const a = makePlugin();
    const b = makePlugin();
    a.storeId = "id-a";
    b.storeId = "id-b";
    a.app.vault.adapter.getBasePath = () => "/Users/me/Notes";
    b.app.vault.adapter.getBasePath = () => "/Volumes/usb/Notes";
    expect(a.storeScope()).not.toBe(b.storeScope());
  });

  it("without appId, survives renaming or moving the vault (its merge bases stay with it)", () => {
    const plugin = makePlugin();
    plugin.storeId = "id-a";
    plugin.app.vault.adapter.getBasePath = () => "/Users/me/Notes";
    const before = plugin.storeScope();
    plugin.app.vault.getName = () => "Work";
    plugin.app.vault.adapter.getBasePath = () => "/Users/me/Archive/Work";
    expect(plugin.storeScope()).toBe(before);
  });
});

describe("SyncPlugin.applyPushedChange -- persistence", () => {
  it("tells the push's client whether the vault is indexed, and hands it the recorded versions", async () => {
    const plugin = makePlugin();
    plugin.app.workspace.layoutReady = true;
    plugin.tombstoneVersions = { "a.md": { mtime: 1, size: 1, hash: "h", stamp: 1 } };
    let seen: unknown[] = [];
    client.applyPushedFileChange.mockImplementationOnce(async () => {
      const c = client as unknown as { vaultIndexReady: unknown; tombstoneVersions: unknown };
      seen = [c.vaultIndexReady, c.tombstoneVersions];
    });
    await plugin.applyPushedChange(push("a.md"));
    expect(seen).toEqual([true, plugin.tombstoneVersions]);
  });

  it("saves when the push changed deletedFiles (e.g. a download cancelled a folder's tombstone)", async () => {
    const plugin = makePlugin();
    plugin.deletedFiles["F"] = 1;
    const save = vi.fn(async () => {});
    plugin.saveData = save;
    client.applyPushedFileChange.mockImplementationOnce(async () => {
      delete plugin.deletedFiles["F"];
    });

    await plugin.applyPushedChange(push("F/new.md"));

    expect(save).toHaveBeenCalled();
  });
});

describe("SyncPlugin.syncNow -- retries inside sync()", () => {
  it("a push queued during the retry backoff isn't treated as covered by an earlier attempt's Delta", async () => {
    const plugin = makePlugin();
    client.sync.mockImplementationOnce(async () => {
      client.deltaCompleted = true; // attempt 1 reconciled...
      await plugin.applyPushedChange(push("late.md", true)); // ...a push arrives during the backoff...
      throw new Error("attempts 2 and 3 failed"); // ...and the retries fail
    });

    await plugin.syncNow(true);
    await flush();

    // Not pruned: it wasn't in the snapshot that Delta covered.
    expect(client.sync.mock.calls.length + client.applyPushedFileChange.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("SyncPlugin.syncNow -- pushes for paths the sync failed to download", () => {
  const failedX = { uploaded: 0, downloaded: 0, deleted: 0, failed: 1, updatedPluginIds: [] };

  it("are kept (not pruned) and picked up by a follow-up sync", async () => {
    const plugin = makePlugin();
    plugin.pendingPushes.set("x.md", push("x.md"));
    client.sync.mockImplementationOnce(async () => {
      client.deltaCompleted = true;
      client.failedDownloadPaths = new Set(["x.md"]);
      return failedX;
    });

    await plugin.syncNow(true);
    await flush();

    expect(client.sync).toHaveBeenCalledTimes(2);
  });

  it("stop being retried when the download keeps failing (no endless full syncs)", async () => {
    vi.useFakeTimers();
    try {
      const plugin = makePlugin();
      plugin.pendingPushes.set("x.md", push("x.md"));
      client.sync.mockImplementation(async () => {
        client.deltaCompleted = true;
        client.failedDownloadPaths = new Set(["x.md"]);
        return failedX;
      });

      await plugin.syncNow(true);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(client.sync.mock.calls.length).toBeLessThanOrEqual(3);
      expect(plugin.pendingPushes.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SyncPlugin.syncNow -- a sync that threw after its Delta", () => {
  it("keeps a queued download push (it may not have been applied) and retries it in a follow-up sync", async () => {
    const plugin = makePlugin();
    plugin.pendingPushes.set("y.md", push("y.md"));
    client.sync.mockImplementationOnce(async () => {
      client.deltaCompleted = true;
      throw new Error("save failed after the Delta");
    });

    await plugin.syncNow(true);
    await flush();

    expect(client.sync).toHaveBeenCalledTimes(2);
  });

  it("drops a queued deletion push outright -- never kept around to be replayed later", async () => {
    const plugin = makePlugin();
    plugin.pendingPushes.set("x.md", push("x.md", true));
    client.sync.mockImplementationOnce(async () => {
      client.deltaCompleted = true;
      throw new Error("save failed after the Delta");
    });

    await plugin.syncNow(true);

    expect(plugin.pendingPushes.has("x.md")).toBe(false);
    expect(client.sync).toHaveBeenCalledTimes(1);
  });

  it("still counts as reconciled: pushes queued before it are not replayed", async () => {
    const plugin = makePlugin();
    plugin.pendingPushes.set("x.md", push("x.md", true));
    client.sync.mockImplementationOnce(async () => {
      client.deltaCompleted = true;
      throw new Error("save failed after the Delta");
    });

    await plugin.syncNow(true);
    await flush();

    expect(client.applyPushedFileChange).not.toHaveBeenCalled();
  });
});

describe("SyncPlugin -- deferred catch-up sync after the follow-up cap", () => {
  it("runs on its own timer, which steady local typing (debounce re-arms) cannot postpone", async () => {
    vi.useFakeTimers();
    try {
      const plugin = makePlugin();
      plugin.pushFollowUpSyncsInARow = 1; // cap already reached
      client.sync.mockImplementationOnce(async () => {
        await plugin.applyPushedChange(push("remote.md")); // queued: isSyncing
        return { uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] };
      });

      await plugin.syncNow(true);
      expect(client.sync).toHaveBeenCalledTimes(1);

      // The user keeps typing: every modify re-arms the 3s debounce.
      for (let i = 0; i < 4; i++) {
        plugin.triggerDebouncedSync();
        await vi.advanceTimersByTimeAsync(1000);
      }

      expect(client.sync).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is cancelled when another full sync runs first -- that sync already covered the dropped pushes", async () => {
    vi.useFakeTimers();
    try {
      const plugin = makePlugin();
      plugin.pushFollowUpSyncsInARow = 1;
      client.sync.mockImplementationOnce(async () => {
        await plugin.applyPushedChange(push("remote.md"));
        return { uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] };
      });
      await plugin.syncNow(true); // schedules the deferred sync
      await vi.advanceTimersByTimeAsync(1000);
      await plugin.syncNow(true); // e.g. a manual "Sync now"

      await vi.advanceTimersByTimeAsync(10000);

      expect(client.sync).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-parks (doesn't replay) the dropped pushes if the deferred sync itself fails before its Delta", async () => {
    // They were parked because they may already be stale -- replaying them could trash a note
    // the user re-created since. The next sync that does reconcile absorbs them.
    vi.useFakeTimers();
    try {
      const plugin = makePlugin();
      plugin.pushFollowUpSyncsInARow = 1;
      client.sync
        .mockImplementationOnce(async () => {
          await plugin.applyPushedChange(push("remote.md", true));
          return { uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] };
        })
        .mockRejectedValueOnce(new Error("offline")); // the deferred sync

      await plugin.syncNow(true);
      await vi.advanceTimersByTimeAsync(5000);

      expect(client.applyPushedFileChange).not.toHaveBeenCalled();
      expect(plugin.parkedPushes.has("remote.md")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("nothing can arm the debounced sync after unload (onunload couldn't clear it any more)", () => {
    const plugin = makePlugin();
    plugin.onunload();
    plugin.triggerDebouncedSync();
    expect(plugin.debounceTimer).toBeNull();
  });

  it("a newer push for a parked path replaces it -- the stale one is never replayed", async () => {
    vi.useFakeTimers();
    try {
      const plugin = makePlugin();
      plugin.pushFollowUpSyncsInARow = 1;
      client.sync
        .mockImplementationOnce(async () => {
          await plugin.applyPushedChange(push("X.md", true)); // parked once the cap is hit
          return { uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] };
        })
        .mockRejectedValueOnce(new Error("offline")); // the deferred sync fails before its Delta

      await plugin.syncNow(true);
      await plugin.applyPushedChange(push("X.md")); // re-created on the other device, applied live
      await vi.advanceTimersByTimeAsync(5000);

      const applied = client.applyPushedFileChange.mock.calls.map((c) => (c[0] as { is_deleted: boolean }).is_deleted);
      expect(applied).toEqual([false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnecting with pushes still parked schedules the sync that absorbs them", () => {
    const plugin = makePlugin();
    plugin.parkedPushes.set("b.md", push("b.md"));
    plugin.handleTransportReady(42);
    expect(plugin.lastKnownChangeId).toBe(42);
    expect(plugin.deferredSyncTimer).not.toBeNull();
  });

  it("is cancelled on unload", async () => {
    vi.useFakeTimers();
    try {
      const plugin = makePlugin();
      plugin.pushFollowUpSyncsInARow = 1;
      client.sync.mockImplementationOnce(async () => {
        await plugin.applyPushedChange(push("remote.md"));
        return { uploaded: 0, downloaded: 0, deleted: 0, failed: 0, updatedPluginIds: [] };
      });
      await plugin.syncNow(true);

      plugin.onunload();
      await vi.advanceTimersByTimeAsync(10000);

      expect(client.sync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
