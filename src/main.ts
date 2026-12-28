import { CapacitorAdapter, DataAdapter, FileSystemAdapter, Plugin, Notice, FileView, TAbstractFile, TFile, WorkspaceLeaf, TFolder, setIcon, setTooltip } from "obsidian";
import { SyncSettingTab } from "./settingsTab";
import { getDefaultSettings, type SyncPluginSettings } from "./settings";
import { loadToken, hasToken, saveToken, loadE2eePassword, saveE2eePassword } from "./tokenStore";
import { SyncClient, type SyncProgressPhase } from "./syncClient";
import { isIgnoredPath } from "./ignoreRule";
import { WsSyncTransport, WsTransportError, HEARTBEAT_CHECK_INTERVAL_MS, type PushedFileChangeMeta } from "./wsTransport";
import { WsSyncTransportAdapter } from "./wsSyncTransportAdapter";
import type { SyncTransport } from "./syncTransport";
import { PublishModal } from "./publishModal";
import { SharedSitePickerModal } from "./sharedSitePickerModal";
import { isPublishSupportedFile } from "./publishEligibility";
import { SyncHistoryModal } from "./syncHistoryModal";
import { LocalSnapshotStore } from "./localSnapshotStore";
import { ContentHashCache, type CachedHash } from "./contentHashCache";
import type { TombstoneVersion } from "./syncClient";
import { LastSyncedHashStore } from "./lastSyncedHashStore";
import { decideAfterFullSync, pruneCoveredPushes } from "./pushQueuePolicy";
import { SyncDiagnosticsLog } from "./syncDiagnosticsLog";
import { SyncDiagnosticsModal } from "./syncDiagnosticsModal";
import { t } from "./i18n";
import { errorMessage } from "./errorMessage";
import { applyJitter, LIVE_SYNC_SAFETY_NET_INTERVAL_MS, nextBackoffMs } from "./liveUpdates";
import { describeLiveStatus, type LiveConnectionState } from "./liveStatus";
import { ConnectionSlots, connectWithDeadline } from "./connectionGuard";
import { ManualSyncGate } from "./manualSyncGate";

// Overall cap on a single connect attempt (WS handshake + init round trip), enforced independently
// of the heartbeat timer so a hung attempt can never stall runLiveUpdateLoop().
const CONNECT_DEADLINE_MS = 30_000;

// Plugin.loadData() returns Promise<any> -- narrowing it to this shape right at the read site
// (matching what savePluginData() below actually writes) keeps the `any` from flowing into
// this.settings/this.deletedFiles. `settings` also covers the pre-wrapper format, where the
// loaded object *was* the flat settings (see the `data.settings || data` fallback below).
interface PersistedPluginData {
  settings?: Partial<SyncPluginSettings>;
  deletedFiles?: Record<string, number>;
  lastKnownPluginPaths?: Record<string, number>;
  lastKnownChangeId?: number;
  syncedChangeId?: number;
  syncedChangeStamp?: number;
  legacyMergeBasesImported?: boolean;
  cursorScope?: string;
  legacyHashCacheRetired?: boolean;
  configScanVersions?: Record<string, TombstoneVersion>;
  tombstoneVersions?: Record<string, TombstoneVersion>;
  storeId?: string;
}

// The "Vault Sync" ribbon button has no core equivalent, so there's no core translation key for
// it either -- plugins.sync.label-vault-sync-ribbon is our own.
function vaultSyncRibbonLabel(): string {
  return t("plugins.sync.label-vault-sync-ribbon", "Vault Sync");
}

// DataAdapter's public interface has no getFullPath — it only exists on the concrete desktop
// (FileSystemAdapter) and mobile (CapacitorAdapter) implementations (both @public), so we narrow
// via instanceof. Supporting only desktop would break sync entirely on mobile, so both are handled.
function getAdapterFullPath(adapter: DataAdapter, normalizedPath: string | undefined): string {
  if (!normalizedPath) {
    throw new Error(t("settings.error-path-unresolved", "Could not resolve the path."));
  }
  if (adapter instanceof FileSystemAdapter || adapter instanceof CapacitorAdapter) {
    return adapter.getFullPath(normalizedPath);
  }
  throw new Error(t("settings.error-unsupported-platform", "Unsupported platform."));
}

// Delay before the catch-up sync that replaces dropped pushes (see scheduleDeferredSync).
const DEFERRED_SYNC_DELAY_MS = 3000;

export default class SyncPlugin extends Plugin {
  declare settings: SyncPluginSettings;
  hasStoredToken = false;
  /** E2EE sync password, cached in memory from app.secretStorage -- never persisted to data.json. */
  e2eePassword = "";
  deletedFiles: Record<string, number> = {};
  // Snapshot of .obsidian/plugins/** paths seen on the last successful sync (raw, unfiltered by
  // ignorePatterns) -- diffed against the current listing each sync to detect plugin removals,
  // since vault.on("delete", ...) never fires for config-dir paths. See #7_플러그인_동기화_구현_계획.md.
  lastKnownPluginPaths: Record<string, number> = {};
  // Version catch-up baseline (PR2/PR3 of #14_옵시디언싱크_정렬_구현계획.md) -- the
  // vault_change_log change_id this device last caught up to on the server, sent back in every
  // init so a reconnect only needs to replay what changed since then (via a catch-up `push`
  // burst) instead of a full delta_req scan. 0 means "no baseline yet" (brand-new device or
  // first sync ever), which the server takes as a signal to skip the catch-up burst entirely.
  // A single scalar, unlike lastSyncedHashStore/contentHashCache (per-path, IndexedDB-backed) --
  // this is one number per vault, so it rides along with the plugin's existing data.json
  // persistence (savePluginData()) rather than warranting a whole separate store.
  lastKnownChangeId = 0;
  snapshotStore!: LocalSnapshotStore;
  contentHashCache!: ContentHashCache;
  lastSyncedHashStore!: LastSyncedHashStore;
  syncDiagnosticsLog!: SyncDiagnosticsLog;
  settingTab!: SyncSettingTab;
  // Explicit `number`, not ReturnType<typeof window.setInterval/setTimeout>: with @types/node
  // present (for esbuild.config.mjs), that resolves to Node's Timeout instead of the browser's
  // number -- but window.setInterval/setTimeout always return a number in the Electron/browser
  // renderer context a plugin actually runs in.
  private debounceTimer: number | null = null;
  private ribbonReplaceTimers: number[] = [];
  // Paths the in-progress sync is currently writing to the vault itself -- shared with SyncClient
  // (see syncClient.ts's writeSelfPath) so the vault event listeners below can tell "sync just
  // wrote this" apart from a genuine local edit and skip re-arming the debounced sync for it.
  // Without this, every downloaded file (or applied server-side deletion) looked identical to the
  // user having just edited it, so a sync that pulled anything down always queued a pointless
  // extra sync 3 seconds later.
  private selfWritePaths: Set<string> = new Set();
  // Prevents overlapping syncNow() calls (manual click racing the debounce timer or the
  // safety-net's periodic sync, or two manual clicks in a row) from each computing their own
  // independent Delta and stepping on each other -- a request to sync while one is already
  // running is queued instead, and runs once the current one finishes.
  private isSyncing = false;
  // True while the user's own "Sync now" runs -- automatic sync (ws pushes, debounced local edits,
  // the 30s safety net, reconnect catch-up) is ignored meanwhile. See manualSyncGate.ts.
  private manualSyncGate = new ManualSyncGate();
  // Mirrors real Obsidian core Sync's own persistent error indicator (this.error/fileRetry in
  // its SyncStore) -- true once a sync attempt either threw or finished with files still failing
  // after in-sync retries, cleared again only by a subsequent sync that completes clean. Read by
  // setIdleStatus() so the status bar keeps showing "error" through reconnects/idle periods
  // instead of quietly reverting to "synced" the moment the connection itself recovers. See
  // llm-wiki/12-*.md.
  private lastSyncFailed = false;
  // null = nothing queued. Otherwise, whether the queued request should stay silent (see
  // syncNow's own `silent` param) -- if any queued attempt wants Notices shown, this ends up
  // false, so a manual click never gets silently swallowed just because an automatic sync
  // happened to already be queued in front of it.
  private syncQueuedSilent: boolean | null = null;
  // Pushed single-file changes that arrived while a sync/another push was being applied, keyed
  // by path (a newer push for the same path replaces the older one). Applied one at a time by
  // drainPendingPushes() once the current work finishes.
  private pendingPushes = new Map<string, PushedFileChangeMeta>();
  // Follow-up full syncs run back to back because pushes kept arriving -- capped by
  // decideAfterFullSync() (see pushQueuePolicy.ts) so they can't chain forever.
  private pushFollowUpSyncsInARow = 0;
  // The server change id as of this device's last full sync that applied everything -- sent with
  // every Delta, so the server deletes only versions this device has seen (see SyncClient's
  // conditional deletes). Persisted.
  syncedChangeId = 0;
  syncedChangeStamp: number | undefined;
  // Whether the merge bases of the old, vault-shared store (pre-0.0.39) were imported -- once.
  private legacyMergeBasesImported = false;
  private legacyMergeBasesImport: Promise<void> | null = null;
  // The store didn't open this session: not tried again until a restart.
  private legacyImportUnavailable = false;
  // Consecutive -2 (couldn't read the old store) this session: given up after 3.
  private legacyImportFailures = 0;
  private pendingVersionLookups = new Set<Promise<void>>();
  // How long a sync waits for them: a lookup that never settles mustn't hold syncing up.
  private versionLookupTimeoutMs = 5000;
  // What syncedChangeId covers (server, vault, what's synced) -- see cursorScopeNow().
  private cursorScope = "";
  private legacyHashCacheRetired = false;
  private configScanVersions: Record<string, TombstoneVersion> = {};
  // Per pending tombstone: the deleted version (see SyncClient.tombstoneVersions).
  tombstoneVersions: Record<string, TombstoneVersion> = {};
  // Random per-vault id naming this vault's IndexedDB stores when neither app.appId nor a vault
  // base path is available (see storeScope). Persisted.
  storeId = "";
  // The catch-up sync scheduled once the push follow-up cap is hit (see pushQueuePolicy.ts) --
  // its own timer, not the debounce: local edits re-arm the debounce on every keystroke, which
  // would keep postponing the remote changes those dropped pushes carried.
  private deferredSyncTimer: number | null = null;
  // Pushes set aside when the follow-up cap was hit -- not replayed live (they may be stale), but
  // handed to the deferred sync, which drops them once its Delta reconciles or replays them if it
  // fails before that.
  private parkedPushes = new Map<string, PushedFileChangeMeta>();
  // Set once in onunload() so an in-flight runLiveUpdateLoop() notices (between reads/retries)
  // and stops re-looping, instead of holding the plugin process open forever.
  private unloading = false;
  // Guards against starting a second concurrent loop (e.g. the setting gets toggled on twice in
  // a row) -- see startLiveUpdatesIfNeeded().
  private liveUpdatesLoopRunning = false;
  // Read by settingsTab.ts (via describeLiveStatus()) to render the connection-status line next
  // to the "Live updates" toggle -- the settings tab is the only status surface guaranteed to be
  // visible on mobile, since Obsidian mobile has no status bar by default (see statusBarItemEl).
  liveConnectionState: LiveConnectionState = "disabled";
  // Desktop-only in practice: Obsidian mobile ships a status bar element but keeps it hidden
  // unless the user opts in (Settings > Appearance > "Show status bar"), so this is a bonus for
  // desktop users rather than the primary indicator -- see liveConnectionState above for that.
  private statusBarItemEl: HTMLElement | null = null;
  // Single persistent WS connection, shared by every syncNow()/testConnection() call and by the
  // live-push loop -- reused across calls instead of a fresh connection (and auth round trip)
  // per sync, matching #11_websocket_동기화_프로토콜_설계.md's whole premise. Null whenever no
  // connection currently exists (never connected yet, or it dropped -- see wsTransport's
  // onClose); getTransport() connects on demand and caches the result here.
  // `wsSlots.attempt` is the connection still being established (not yet usable); `established`
  // is the one getTransport() hands out. Tracked separately so dropping "the connection" also
  // reaches an in-flight attempt -- see connectionGuard.ts.
  private wsSlots = new ConnectionSlots<WsSyncTransport>();
  private get wsTransport(): WsSyncTransport | null {
    return this.wsSlots.established;
  }
  private set wsTransport(ws: WsSyncTransport | null) {
    this.wsSlots.established = ws;
  }
  private wsHeartbeatTimer: number | null = null;
  // Coalesces concurrent getTransport() callers (e.g. the live-update loop reconnecting while a
  // manual sync is also trying to connect) onto the same in-flight connect() instead of racing
  // multiple sockets.
  private wsConnecting: Promise<WsSyncTransport> | null = null;
  // Lets runLiveUpdateLoop await "this connection dropped" instead of polling -- resolved by
  // the onClose handler set up alongside wsTransport in getTransport().
  private wsClosedPromise: Promise<void> | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.hasStoredToken = await hasToken(this.app);
    this.syncDiagnosticsLog = new SyncDiagnosticsLog(this.app);
    this.settingTab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // Callback target for the "Log in" button in settings: opens the server's /login page in the
    // system browser, and once the user authenticates there, it redirects back here with a
    // freshly issued device token instead of making the user copy/paste one by hand.
    this.registerObsidianProtocolHandler("pumice-auth", async (params) => {
      const token = params.token;
      if (!token) {
        new Notice(t("settings.msg-login-callback-missing-token", "Login callback is missing a token."));
        return;
      }
      await saveToken(this.app, token);
      this.hasStoredToken = true;
      new Notice(
        params.username
          ? t("settings.msg-login-success-named", "Logged in as {{username}} — token saved.", { username: params.username })
          : t("settings.msg-login-success", "Logged in — token saved.")
      );
      // Connect-once-configured (see startLiveUpdatesIfNeeded's own comment) -- starts the
      // persistent connection immediately rather than waiting for the next syncNow()/app restart.
      this.startLiveUpdatesIfNeeded();
      // The settings tab may already be open (that's usually how the user got to the "Log in"
      // button in the first place) and won't otherwise know the token changed underneath it --
      // refresh it so it reflects the new state instead of still showing the login prompt.
      // update() rebuilds the declarative definitions returned by getSettingDefinitions().
      this.settingTab.update();
    });

    // Local snapshots: instead of reading core File Recovery's undocumented IndexedDB schema, we keep
    // our own DB and subscribe to vault events ourselves (localSnapshotStore.ts). This feature is
    // completely unaffected if core changes its storage format or File Recovery gets disabled.
    this.snapshotStore = new LocalSnapshotStore(this.app, () => ({
      intervalMinutes: this.settings.localSnapshotIntervalMinutes,
      keepDays: this.settings.localSnapshotKeepDays,
    }));
    await this.snapshotStore.init();

    // Lets the Publish diff scan skip re-hashing files whose content hasn't changed since the last
    // scan (see contentHashCache.ts) — important once a vault has more than a few hundred files.
    this.contentHashCache = new ContentHashCache();
    await this.contentHashCache.init(this.storeScope());

    // Tracks the last content hash both this device and the server agreed on per path -- the
    // "base" version the always-on 3-way text merge diffs local/remote changes against.
    this.lastSyncedHashStore = new LastSyncedHashStore();
    await this.lastSyncedHashStore.init(this.storeScope());

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) void this.snapshotStore.onFileChanged(file);
      })
    );
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file) void this.snapshotStore.onFileChanged(file);
      })
    );
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          if (file instanceof TFile) void this.snapshotStore.onFileChanged(file);
        })
      );
    });
    this.registerInterval(window.setInterval(() => void this.snapshotStore.resave(), 60_000));
    this.registerInterval(window.setInterval(() => void this.snapshotStore.cleanup(), 3_600_000));

    this.addCommand({
      id: "sync-now",
      name: t("settings.option-sync-now", "Sync now"),
      callback: () => this.syncNow(),
    });

    this.addCommand({
      id: "publish-changes",
      name: t("plugins.publish.action-publish-changes", "Publish changes"),
      callback: () => new PublishModal(this.app, this).open(),
    });

    // Site collaboration (see 36_실제_아키텍처_전환_Site_collaboration.md) -- command palette
    // only for now (no ribbon icon/settings-tab shortcut), a deliberate minimal-footprint choice.
    this.addCommand({
      id: "publish-shared-site",
      name: t("plugins.publish.action-publish-shared-site", "Publish a shared site…"),
      callback: () => new SharedSitePickerModal(this.app, this).open(),
    });

    this.addCommand({
      id: "open-sync-diagnostics-log",
      name: t("plugins.sync.action-open-diagnostics-log", "Open sync diagnostics log"),
      callback: () => new SyncDiagnosticsModal(this.app, this).open(),
    });

    this.addRibbonIcon("refresh-cw", vaultSyncRibbonLabel(), () => this.syncNow());
    this.addRibbonIcon("paper-plane", t("plugins.publish.action-publish-changes", "Publish changes"), () =>
      new PublishModal(this.app, this).open()
    );

    // 1. Add our own ribbon button for opening version history
    const ourRibbonEl = this.addRibbonIcon("history", t("plugins.sync.menu-opt-view-version-history", "Open version history"), () => {
      const activeFile = this.app.workspace.getActiveFile();
      if (!activeFile) {
        new Notice(t("interface.empty-state.no-file-open", "No file is open."));
        return;
      }
      new SyncHistoryModal(this.app, this, activeFile).open();
    });
    ourRibbonEl.setAttribute("data-grpc-sync-history-ribbon", "1");

    // 2. Find core's original version-history ribbon button and replace it with ours
    const replaceCoreRibbonButton = () => {
      const ribbonContainer = activeDocument.querySelector(".side-dock-ribbon, .ribbon-bar");
      if (!ribbonContainer) return;

      const buttons = ribbonContainer.querySelectorAll(".side-dock-ribbon-action, .clickable-icon");
      let coreButton: HTMLElement | null = null;

      const coreLabel = t("plugins.sync.menu-opt-view-version-history", "Open version history");
      buttons.forEach((btn) => {
        const label = btn.getAttribute("aria-label") || "";
        const isOur = btn.getAttribute("data-grpc-sync-history-ribbon") === "1";

        if (!isOur && (label === coreLabel || label.toLowerCase().includes("version history"))) {
          coreButton = btn as HTMLElement;
        }
      });

      if (coreButton && (coreButton as HTMLElement).parentNode) {
        (coreButton as HTMLElement).parentNode!.insertBefore(ourRibbonEl, coreButton);
        (coreButton as HTMLElement).remove();
      }
    };

    this.app.workspace.onLayoutReady(() => {
      replaceCoreRibbonButton();
      for (const delay of [100, 500, 1000, 2000, 4000]) {
        this.ribbonReplaceTimers.push(window.setTimeout(replaceCoreRibbonButton, delay));
      }
    });

    // Register file-change event listeners (tombstone tracking + smart debounced live sync)
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        // A sync applying a server-side deletion (fileManager.trashFile/adapter.remove in
        // syncClient.ts) fires this same event -- without this check it looked identical to the
        // user deleting the file themselves, re-adding a tombstone for a deletion sync had just
        // finished reconciling and queuing a needless follow-up sync.
        if (this.selfWritePaths.has(file.path)) {
          this.logDebug(`Ignoring self-triggered "delete" event for ${file.path} (sync is applying this itself)`);
          this.closeLeavesShowing(file.path);
          return;
        }
        this.handleLocalDelete(file);
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (this.selfWritePaths.has(file.path) || this.selfWritePaths.has(oldPath)) {
          this.logDebug(`Ignoring self-triggered "rename" event for ${oldPath} -> ${file.path} (sync is applying this itself)`);
          return;
        }
        this.handleLocalRename(file.path, oldPath, file);
      })
    );

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        // Same reasoning as "delete" above -- a downloaded file that's new to this device fires
        // "create", not "modify".
        if (this.selfWritePaths.has(file.path)) {
          this.logDebug(`Ignoring self-triggered "create" event for ${file.path} (sync is applying this itself)`);
          return;
        }
        this.handleLocalCreate(file.path);
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        // Same reasoning as "delete" above -- an existing file a sync just overwrote with the
        // server's content fires "modify" exactly like a real local edit would.
        if (this.selfWritePaths.has(file.path)) {
          this.logDebug(`Ignoring self-triggered "modify" event for ${file.path} (sync is applying this itself)`);
          return;
        }
        this.triggerDebouncedSync();
      })
    );

    this.statusBarItemEl = this.addStatusBarItem();
    this.startLiveUpdatesIfNeeded();

    // The OS knows the network changed long before a half-open socket reveals it. "offline":
    // drop the (necessarily dead) connection now so in-flight requests fail fast instead of
    // waiting out their 60s timeout. "online": whatever socket survived a sleep/roam is
    // suspect, so replace it -- the live loop reconnects and syncs immediately.
    this.registerDomEvent(window, "offline", () => {
      this.logDebug("Network went offline -- dropping the live connection");
      this.wsSlots.closeAll();
    });
    this.registerDomEvent(window, "online", () => {
      this.logDebug("Network is back online -- re-establishing the live connection");
      this.wsSlots.closeAll();
    });

    // Folder context menu — toggles publish "included folder" status. Core Publish itself has no
    // folder right-click menu at all (reverse-engineered from obsidian.asar: the file-menu handler
    // is gated to TFile instances only, and there's no files-menu registration either) — we reuse
    // the exact mechanism core actually uses (the included-folders setting, the same
    // publishIncludeFolders that SiteFiltersSection manages), just exposed through our own
    // quick-toggle entry point instead of requiring a trip through the settings modal.
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFolder)) return;
        const includeFolders = this.settings.publishIncludeFolders
          .split("\n").map((p) => p.trim()).filter(Boolean);
        const isIncluded = includeFolders.includes(file.path);
        menu.addItem((item) => {
          item
            .setTitle(t("plugins.publish.option-included-folders", "Included folders"))
            .setIcon("paper-plane")
            .setSection("action")
            .setChecked(isIncluded)
            .onClick(async () => {
              const next = isIncluded
                ? includeFolders.filter((p) => p !== file.path)
                : [...includeFolders, file.path];
              this.settings.publishIncludeFolders = next.join("\n");
              await this.saveSettings();
              new Notice(
                isIncluded
                  ? t("plugins.publish.msg-folder-excluded", "Removed from included folders.")
                  : t("plugins.publish.msg-folder-included", "Added to included folders.")
              );
            });
        });
      })
    );

    // File context menu — publish current file (matches original Obsidian behavior: opens the modal)
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file, source) => {
        if (!(file instanceof TFile)) return; // exclude TFolder
        if (!isPublishSupportedFile(file.extension, file.name)) return; // matches real Obsidian's isFileSupported
        const publishFileLabel = t("plugins.publish.action-publish-file", "Publish current file");
        menu.addItem((item) => {
          item
            .setTitle(publishFileLabel)
            .setIcon("paper-plane")
            .setSection("action")
            .onClick(() => {
              new PublishModal(this.app, this, file).open();
            });
        });

        // Add our own item at the same three spots where core Sync adds "Open version history"
        // (confirmed via obsidian.asar/app.js: "tab-header" | "more-options" |
        // "file-explorer-context-menu"). Just specifying .setSection("view"), same as core, is
        // enough — Menu.sort() renders items within the same section in the order they were added
        // (core loads first and adds first, so ours always ends up after core's), so there's no
        // need for private APIs like searching Menu.items or repositioning MenuItem.dom.
        if (source === "more-options" || source === "file-explorer-context-menu" || source === "tab-header") {
          const historyLabel = t("plugins.sync.menu-opt-view-version-history", "Open version history");
          menu.addItem((item) => {
            item
              .setTitle(historyLabel)
              .setIcon("history")
              .setSection("view")
              .onClick(() => {
                new SyncHistoryModal(this.app, this, file).open();
              });
          });
        }

        // Rather than hunting through the DOM to remove the duplicate with core's real "Publish"
        // menu item, we just have the user disable "Publish" under Obsidian's core plugin settings
        // (Settings → Core plugins → disable Publish). That way core never adds the item in the
        // first place, so no cleanup logic is needed.
      })
    );
  }

  private buildWsUrl(): string {
    const protocol = this.settings.useTls ? "wss" : "ws";
    return `${protocol}://${this.settings.serverHost}:${this.settings.serverPort}/ws`;
  }

  // Connects (or reuses) the single shared WS transport -- see wsTransport field comment. Throws
  // if there's no stored token, same as every prior call site that needed one did.
  private async getTransport(): Promise<SyncTransport> {
    if (this.wsTransport) return new WsSyncTransportAdapter(this.wsTransport);
    if (this.wsConnecting) return new WsSyncTransportAdapter(await this.wsConnecting);

    const token = await this.getToken();
    if (!token) {
      throw new Error(t("settings.msg-no-token", "No sync token is set."));
    }

    this.wsConnecting = (async () => {
      const ws = new WsSyncTransport((url) => new WebSocket(url));
      this.wsSlots.attempt = ws;
      // Registered *before* connect() resolves, not after -- a catch-up push burst (PR2 of
      // #14_옵시디언싱크_정렬_구현계획.md) can arrive on the wire immediately once init_ok is
      // sent, and registering these callbacks only once `await ws.connect(...)` returns left a
      // real gap where an early push/ready could be silently dropped (found while designing
      // PR3 -- not previously exploitable in practice since a live push landing in that exact
      // window was rare, but the catch-up burst makes it routine).
      ws.onChangePush((file) => void this.applyPushedChange(file));
      ws.onReady((payload) => this.handleTransportReady(payload.latestChangeId));
      // Per-connection locals, not the shared fields: a late onClose from an OLDER socket (e.g.
      // one torn down by disconnectTransport()) must not clear the heartbeat timer or resolve the
      // closed-promise that now belong to a newer connection -- that left the new connection with
      // no half-open detection, or made runLiveUpdateLoop() spin on an already-resolved promise.
      let closedResolve: () => void = () => {};
      const closedPromise = new Promise<void>((resolve) => (closedResolve = resolve));
      let heartbeatTimer: number | null = null;
      ws.onClose(() => {
        if (this.wsTransport === ws) this.wsTransport = null;
        if (heartbeatTimer !== null) {
          window.clearInterval(heartbeatTimer);
          if (this.wsHeartbeatTimer === heartbeatTimer) this.wsHeartbeatTimer = null;
          heartbeatTimer = null;
        }
        // Real core doesn't visually distinguish "reconnecting" from a fresh connection attempt
        // either -- both just show its "syncing" state with a "Connecting to server" tooltip.
        this.setLiveConnectionState(this.hasStoredToken ? "connecting" : "disabled");
        closedResolve();
      });
      this.wsClosedPromise = closedPromise;
      // Started *before* awaiting connect(), not after -- otherwise a server that never answers
      // init (a dropped frame, an overloaded/stuck server) hangs this call forever with no way to
      // detect it: checkHeartbeat()'s 60s checkRequestTimeouts() is the only timeout mechanism
      // this transport has at all, and connect()'s init request needs that same protection every
      // other request already gets. Safe to start this early because checkHeartbeat() itself
      // knows not to send an idle ping before init succeeds (see wsTransport.ts's `authenticated`
      // flag) -- a real bug found 2026-08-15 investigating a "Test connection does nothing" report;
      // see llm-wiki/11-*.md.
      heartbeatTimer = window.setInterval(() => ws.checkHeartbeat(), HEARTBEAT_CHECK_INTERVAL_MS);
      this.wsHeartbeatTimer = heartbeatTimer;
      try {
        await connectWithDeadline(
          ws.connect(this.buildWsUrl(), {
            token,
            vaultId: this.app.vault.getName(),
            vaultOwner: this.settings.sharedVaultOwner || "",
            deviceName: this.settings.deviceName || "",
            userName: this.settings.userName || "",
            clientVersion: this.manifest.version,
            lastKnownChangeId: this.lastKnownChangeId,
          }),
          () => {
            this.logDebug(`Connect attempt exceeded ${CONNECT_DEADLINE_MS}ms -- aborting it`);
            ws.close();
          },
          CONNECT_DEADLINE_MS,
          { set: (cb, ms) => window.setTimeout(cb, ms), clear: (h) => window.clearTimeout(h as number) }
        );
      } finally {
        if (this.wsSlots.attempt === ws) this.wsSlots.attempt = null;
      }
      this.wsTransport = ws;
      this.setIdleStatus();
      return ws;
    })();

    try {
      return new WsSyncTransportAdapter(await this.wsConnecting);
    } finally {
      this.wsConnecting = null;
    }
  }

  // Public: settingsTab.ts calls this directly when the stored token is deleted, so a logout
  // drops the persistent connection immediately instead of leaving it open (still authenticated
  // under the now-deleted token, from the server's perspective) until it happens to drop on its
  // own -- runLiveUpdateLoop()'s own hasStoredToken check would eventually notice too, but only
  // at its next reconnect/safety-net cycle, not right away.
  disconnectTransport(): void {
    // Closes an in-flight attempt too (its onClose clears its own heartbeat timer) -- clearing the
    // timer below without closing the attempt used to leave a hung connect() with no timeout.
    this.wsSlots.closeAll();
    if (this.wsHeartbeatTimer !== null) {
      window.clearInterval(this.wsHeartbeatTimer);
      this.wsHeartbeatTimer = null;
    }
  }

  async getSyncClient(): Promise<SyncClient> {
    const token = await this.getToken();
    const pluginDir = getAdapterFullPath(this.app.vault.adapter, this.manifest.dir);
    const transport = await this.getTransport();
    return new SyncClient(
      transport,
      this.app.vault,
      this.app.fileManager,
      pluginDir,
      token,
      { ...this.settings, e2eePassword: this.e2eePassword, ownDataPath: `${this.manifest.dir}/data.json` },
      this.deletedFiles,
      async (deleted) => {
        this.deletedFiles = deleted;
        await this.savePluginData();
      },
      this.contentHashCache,
      undefined,
      undefined,
      this.selfWritePaths,
      (level, message) => this.syncDiagnosticsLog.log(level, message),
      this.lastSyncedHashStore,
      this.lastKnownPluginPaths,
      async (paths) => {
        this.lastKnownPluginPaths = paths;
        await this.savePluginData();
      }
    );
  }

  onunload(): void {
    this.unloading = true;
    this.pendingPushes.clear();
    this.parkedPushes.clear();
    this.disconnectTransport();
    if (this.debounceTimer) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.deferredSyncTimer) {
      window.clearTimeout(this.deferredSyncTimer);
      this.deferredSyncTimer = null;
    }
    for (const id of this.ribbonReplaceTimers) window.clearTimeout(id);
    this.ribbonReplaceTimers = [];
    this.snapshotStore?.close();
    this.contentHashCache?.close();
    this.lastSyncedHashStore?.close();
  }

  async loadSettings(): Promise<void> {
    const data = ((await this.loadData()) as PersistedPluginData | null) || {};
    this.settings = Object.assign({}, getDefaultSettings(this.app.vault.configDir), data.settings || data);

    // One-time migration: ConflictResolution narrowed from 4 values to 2 -- "manual"/"merge"
    // removed since text files now always attempt a 3-way merge unconditionally (see
    // 16_conflict_resolution_텍스트_상시병합.md). Both legacy values already behaved exactly
    // like today's "server-wins" for whatever they fell back to (non-text, or no recorded base
    // hash to merge against), so this is lossless there; text files actually improve (they now
    // always try to merge, where before only "merge" mode did). Cast needed since the legacy
    // strings no longer typecheck as ConflictResolution.
    // Written once, at the end, after every field below was read -- a save part-way through
    // would persist the fields not loaded yet as their empty defaults.
    let needsSave = false;
    const legacyConflictResolution = this.settings.conflictResolution as string;
    if (legacyConflictResolution === "manual" || legacyConflictResolution === "merge") {
      this.settings.conflictResolution = "server-wins";
      needsSave = true;
    }

    this.deletedFiles = data.deletedFiles || {};
    this.syncedChangeId = data.syncedChangeId || 0;
    this.syncedChangeStamp = data.syncedChangeStamp;
    this.legacyMergeBasesImported = data.legacyMergeBasesImported === true;
    this.cursorScope = data.cursorScope || "";
    this.legacyHashCacheRetired = data.legacyHashCacheRetired === true;
    this.configScanVersions = data.configScanVersions || {};
    this.tombstoneVersions = data.tombstoneVersions || {};
    this.storeId = data.storeId || "";
    if (!this.storeId) {
      this.storeId = Math.random().toString(36).slice(2) + Date.now().toString(36);
      needsSave = true;
    }
    this.lastKnownPluginPaths = data.lastKnownPluginPaths || {};
    this.lastKnownChangeId = data.lastKnownChangeId || 0;

    // One-time migration: e2eePassword used to be persisted in plaintext here. Move any leftover
    // value into secretStorage (same treatment as the auth token in tokenStore.ts) and never write
    // it back to data.json. It's no longer part of SyncPluginSettings, hence the widened cast --
    // this is specifically reading a field that used to exist, not an arbitrary any-typed access.
    const settingsWithLegacyPassword = this.settings as SyncPluginSettings & { e2eePassword?: string };
    const legacyPassword = settingsWithLegacyPassword.e2eePassword;
    delete settingsWithLegacyPassword.e2eePassword;
    if (legacyPassword) {
      await saveE2eePassword(this.app, legacyPassword);
      needsSave = true;
    }
    if (needsSave) await this.savePluginData();
    this.e2eePassword = await loadE2eePassword(this.app);
  }

  async saveSettings(): Promise<void> {
    await this.savePluginData();
    // A no-op whenever a live-update loop is already up (startLiveUpdatesIfNeeded()'s own
    // guard) -- this only matters right after a token is saved/deleted while the plugin is
    // already running, since hasStoredToken can change without a fresh onload().
    this.startLiveUpdatesIfNeeded();
  }

  async savePluginData(): Promise<void> {
    await this.saveData({
      settings: this.settings,
      deletedFiles: this.deletedFiles,
      syncedChangeId: this.syncedChangeId,
      syncedChangeStamp: this.syncedChangeStamp,
      legacyMergeBasesImported: this.legacyMergeBasesImported,
      cursorScope: this.cursorScope,
      legacyHashCacheRetired: this.legacyHashCacheRetired,
      configScanVersions: this.configScanVersions,
      // Only for tombstones still pending (dropped from memory too).
      tombstoneVersions: this.pruneTombstoneVersions(),
      storeId: this.storeId,
      lastKnownPluginPaths: this.lastKnownPluginPaths,
      lastKnownChangeId: this.lastKnownChangeId,
    });
  }

  /** Injected as gRPC metadata. Exists in memory only. */
  async getToken(): Promise<string> {
    return loadToken(this.app);
  }

  async testConnection(): Promise<void> {
    const token = await this.getToken();
    if (!token) {
      throw new Error(t("settings.msg-no-token", "No sync token is set."));
    }

    const pluginDir = getAdapterFullPath(this.app.vault.adapter, this.manifest.dir);
    const transport = await this.getTransport();
    const client = new SyncClient(
      transport,
      this.app.vault,
      this.app.fileManager,
      pluginDir,
      token,
      { ...this.settings, e2eePassword: this.e2eePassword, ownDataPath: `${this.manifest.dir}/data.json` },
      this.deletedFiles,
      async (deleted) => {
        this.deletedFiles = deleted;
        await this.savePluginData();
      },
      this.contentHashCache
    );
    await client.testConnection();
  }

  // `silent` suppresses every Notice this method would otherwise show (starting/progress/
  // complete/failed/no-token), matching real Obsidian core Sync's own quiet background
  // behavior -- it never pops a toast for a routine automatic sync, only reflecting state via
  // its status indicator (pumice's equivalent: liveConnectionState / the settings tab's
  // "Connection status" line). Pass true from every automatic call site (the 30s safety net,
  // the debounced-local-edit trigger, and the queued-retrigger below) and leave it false for the
  // two genuinely interactive ones (the ribbon icon and the command palette action), where the
  // user is actively waiting for feedback. Failures are still logged to syncDiagnosticsLog
  // either way, just without an interrupting popup when silent.
  async syncNow(silent = false): Promise<void> {
    // A sync already in flight (manual click racing the debounce timer / safety-net's periodic
    // sync, or two triggers in quick succession) is not started a second time in parallel --
    // each one would compute its own independent Delta and step on the other's writes. Instead
    // this request is queued and runs once, right after the current one finishes, so concurrent
    // client/server changes still converge without the user needing to notice and retry manually.
    // Automatic triggers are dropped (not queued) while a manual sync runs: it computes a full
    // Delta of its own, so they would only repeat its work or race its writes.
    if (silent && this.manualSyncGate.shouldIgnoreAutomatic()) {
      this.logDebug("Manual sync in progress -- skipping this automatic sync");
      return;
    }
    if (this.isSyncing) {
      this.logDebug("Sync already in progress -- queuing this request to run once it finishes");
      // Prefer non-silent if anything queued so far wanted Notices -- see syncQueuedSilent's own comment.
      this.syncQueuedSilent = this.syncQueuedSilent === false ? false : silent;
      return;
    }
    this.setSyncActivity(true);
    // A manual sync: automatic syncs and pushes are paused until it ends (manualSyncGate).
    if (!silent) this.manualSyncGate.begin();
    // Pushes queued before this point are covered by this sync's own Delta, which reconciles
    // against the current local and server state -- replaying them afterwards would act on stale
    // events (e.g. trash a note the user re-created at a pushed-deleted path in the meantime).
    // Only dropped once the sync actually succeeds (see the finally block below): a failed sync
    // covered nothing, so they must still be applied.
    // Parked pushes rejoin the queue for this sync to cover (or replay, if it fails before its
    // Delta); a newer push already queued for the same path wins.
    const parkedThisSync = new Set<PushedFileChangeMeta>();
    for (const [path, p] of this.parkedPushes) {
      if (this.pendingPushes.has(path)) continue;
      this.pendingPushes.set(path, p);
      parkedThisSync.add(p);
    }
    this.parkedPushes.clear();
    const coveredPushes = new Map(this.pendingPushes);
    // Whether this attempt should count toward lastSyncFailed once activity turns back off --
    // defaults to false so an early return before a real attempt (e.g. no token configured yet)
    // doesn't count as a failure; set for real inside the actual sync attempt below.
    let failed = false;
    // Set once client.sync() returns (see pushQueuePolicy.ts's `reconciled`), independent of
    // `failed`: a partial per-file failure still means the Delta reconciled every other path.
    let reconciled = false;
    let syncClient: SyncClient | null = null;
    let syncReturned = false;
    // A sync starting now covers whatever the deferred catch-up sync was scheduled for.
    if (this.deferredSyncTimer !== null) {
      window.clearTimeout(this.deferredSyncTimer);
      this.deferredSyncTimer = null;
    }
    try {
      const token = await this.getToken();
      if (!token) {
        if (!silent) new Notice(t("settings.msg-no-token", "No sync token is set."));
        return;
      }

      const phaseLabel: Record<SyncProgressPhase, string> = {
        scan: t("plugins.sync.label-phase-scan", "scan"),
        upload: t("plugins.sync.label-phase-upload", "upload"),
        download: t("plugins.sync.label-phase-download", "download"),
      };
      // duration=0 keeps this Notice open until hide() is called below, so it can be updated in
      // place as progress comes in instead of the old fire-and-forget start/end Notice pair.
      const progressNotice = silent ? null : new Notice(t("settings.msg-sync-starting", "Starting sync..."), 0);

      try {
        const pluginDir = getAdapterFullPath(this.app.vault.adapter, this.manifest.dir);
        const transport = await this.getTransport();
        const client = new SyncClient(
          transport,
          this.app.vault,
          this.app.fileManager,
          pluginDir,
          token,
          { ...this.settings, e2eePassword: this.e2eePassword, ownDataPath: `${this.manifest.dir}/data.json` },
          this.deletedFiles,
          async (deleted) => {
            this.deletedFiles = deleted;
            await this.savePluginData();
          },
          this.contentHashCache,
          ({ phase, done, total }) => {
            progressNotice?.setMessage(t("plugins.sync.msg-sync-progress", "Syncing ({{phase}} {{done}}/{{total}})", { phase: phaseLabel[phase], done, total }));
          },
          ({ delayMs, retriesLeft }) => {
            // Reuses the same progressNotice instead of popping up a separate toast on top of it.
            progressNotice?.setMessage(t("plugins.sync.msg-retry-in-progress", "Sync failed, retrying in {{delay}}ms... ({{retries}} retries left)", { delay: delayMs, retries: retriesLeft }));
          },
          this.selfWritePaths,
          (level, message) => this.syncDiagnosticsLog.log(level, message),
          this.lastSyncedHashStore,
          this.lastKnownPluginPaths,
          async (paths) => {
            this.lastKnownPluginPaths = paths;
            await this.savePluginData();
          }
        );

        await this.importLegacyMergeBasesOnce();
        // Bounded: a lookup that never settles can't hold the sync up. The timer is cleared as
        // soon as the race settles, so no sync leaves one running.
        let lookupTimer: number | undefined;
        try {
          await Promise.race([
            Promise.all([...this.pendingVersionLookups]),
            new Promise<void>((resolve) => {
              lookupTimer = window.setTimeout(resolve, this.versionLookupTimeoutMs);
            }),
          ]);
        } finally {
          if (lookupTimer !== undefined) window.clearTimeout(lookupTimer);
        }
        // The cursor means "saw every version up to N" of one server's vault, for the paths this
        // device syncs: when any of that changes (another server or vault, a path un-ignored,
        // plugin sync turned on), it starts over.
        const scope = this.cursorScopeNow();
        if (scope !== this.cursorScope) {
          this.syncedChangeId = 0;
          this.syncedChangeStamp = undefined;
          this.cursorScope = scope;
          await this.savePluginData();
        }
        client.syncedChangeId = this.syncedChangeId;
        client.tombstoneVersions = this.tombstoneVersions;
        client.configScanVersions = this.configScanVersions;
        client.vaultIndexReady = this.app.workspace.layoutReady;
        client.syncedChangeStamp = this.syncedChangeStamp;
        // Only now: a failure before this point never has afterDelta adopt the client's defaults.
        syncClient = client;
        const result = await client.sync();
        reconciled = true;
        syncReturned = true;
        failed = result.failed > 0;
        progressNotice?.hide();
        if (!silent) {
          new Notice(
            result.failed > 0
              ? t(
                  "settings.msg-sync-complete-with-failed",
                  "Sync complete: {{uploaded}} uploaded, {{downloaded}} downloaded, {{deleted}} deleted, {{failed}} failed after retrying",
                  { uploaded: result.uploaded, downloaded: result.downloaded, deleted: result.deleted, failed: result.failed }
                )
              : t("settings.msg-sync-complete", "Sync complete: {{uploaded}} uploaded, {{downloaded}} downloaded, {{deleted}} deleted", {
                  uploaded: result.uploaded,
                  downloaded: result.downloaded,
                  deleted: result.deleted,
                })
          );
        }
        await this.reloadUpdatedPlugins(result.updatedPluginIds);
      } catch (e: unknown) {
        failed = true;
        progressNotice?.hide();
        console.error("Sync failed:", e);
        this.syncDiagnosticsLog.log("warn", `Sync failed: ${errorMessage(e)}`);
        if (!silent) new Notice(t("settings.msg-sync-failed", "Sync failed: {{error}}", { error: errorMessage(e) }));
      }
    } finally {
      if (!silent) this.manualSyncGate.end();
      // A throw after the Delta came back still reconciled everything that Delta covered.
      if (syncClient?.deltaCompleted) reconciled = true;
      if (syncClient && !this.unloading) void this.afterDelta(syncClient);
      this.setSyncActivity(false, failed);
      if (!reconciled) {
        // Parked pushes may already be stale (that's why they were parked) -- a sync that never
        // reconciled mustn't replay them. Back to parking; the next sync that does reconcile
        // absorbs them. (No reschedule: offline, that would just retry every few seconds.)
        for (const p of parkedThisSync) {
          if (this.pendingPushes.get(p.path) === p) {
            this.pendingPushes.delete(p.path);
            this.parkedPushes.set(p.path, p);
          }
        }
      }
      if (reconciled) {
        // A download push the sync didn't manage to apply stays queued (downloads are never
        // destructive -- conflicts are merged/backed up -- unlike a stale deletion push, which is
        // still dropped). The follow-up logic below then retries it, bounded by the same cap.
        const failedDownloads = syncClient?.failedDownloadPaths ?? new Set<string>();
        // Parked pushes already had their retry (this deferred sync) -- not kept again, or a
        // download that keeps failing would re-park and re-sync forever. Deliberately also when
        // this sync threw after its Delta: keeping them then re-parks on every flaky-network
        // failure, the same loop. Whatever they carried is picked up by the next sync anyway
        // (the periodic safety-net sync at the latest).
        const unapplied = (push: PushedFileChangeMeta) =>
          !push.isDeleted && !parkedThisSync.has(push) && (!syncReturned || failedDownloads.has(push.path));
        pruneCoveredPushes(this.pendingPushes, coveredPushes, unapplied);
      }
      const decision = decideAfterFullSync({
        unloading: this.unloading,
        queuedSync: this.syncQueuedSilent !== null,
        reconciled,
        pendingCount: this.pendingPushes.size,
        followUpsInARow: this.pushFollowUpSyncsInARow,
      });
      this.pushFollowUpSyncsInARow = decision.followUpsInARow;
      switch (decision.action) {
        case "run-queued-sync": {
          const queuedSilent = this.syncQueuedSilent ?? true;
          this.syncQueuedSilent = null;
          this.logDebug("Running the sync that was queued while the previous one was in progress");
          void this.syncNow(queuedSilent);
          break;
        }
        case "follow-up-sync":
          // See pushQueuePolicy.ts: re-reads both sides instead of replaying possibly-stale pushes.
          this.logDebug("Pushes arrived during the full sync -- running a follow-up sync instead of replaying them");
          void this.syncNow(true);
          break;
        case "deferred-sync":
          // Follow-up cap hit: don't replay possibly-stale pushes, re-sync a little later instead.
          for (const [path, p] of this.pendingPushes) this.parkedPushes.set(path, p);
          this.pendingPushes.clear();
          this.logDebug("Pushes kept arriving during follow-up syncs -- deferring the next full sync");
          this.scheduleDeferredSync();
          break;
        case "drain":
          // Failed sync: nothing was reconciled, so the queued pushes are still the best information.
          this.drainPendingPushes();
          break;
        case "none":
          break;
      }
    }
  }

  // 2026-08 push-metadata fidelity follow-up (see #11_websocket_동기화_프로토콜_설계.md and
  // llm-wiki/03-*.md): applies exactly the one file a `push` notification named, instead of
  // running a full syncNow()/Delta for every remote change no matter how much actually changed
  // (matching real Obsidian Sync's per-file push). Shares syncNow()'s isSyncing mutex -- while a
  // full sync or another push is being applied, the push is queued in pendingPushes (not
  // dropped, not turned into a full sync) and applied one file at a time afterwards, so two
  // SyncClient instances never write the same path at once (writeSelfPath's selfWritePaths set
  // is shared plugin-wide).
  private async applyPushedChange(file: PushedFileChangeMeta): Promise<void> {
    if (this.manualSyncGate.shouldIgnoreAutomatic()) {
      this.logDebug(`Manual sync in progress -- ignoring pushed change for ${file.path}`);
      return;
    }
    if (this.unloading) return;
    // Newer than whatever was parked for this path -- the parked one must never be replayed.
    this.parkedPushes.delete(file.path);
    if (this.isSyncing) {
      // Never drop it: a rename arrives as two near-simultaneous pushes (new path, then the old
      // path's deletion), and the second lands while the first is still being applied. Queue it
      // (latest push per path wins) and apply it, still one file at a time, as soon as the
      // current work finishes -- see drainPendingPushes().
      this.logDebug(`Sync already in progress -- queuing pushed change for ${file.path}${file.isDeleted ? " (deleted)" : ""}`);
      this.pendingPushes.set(file.path, file);
      return;
    }
    // Marked busy before the first await: getToken() yields, and a second push arriving in that
    // window would otherwise pass the isSyncing check above and run concurrently with this one.
    this.setSyncActivity(true);
    let failed = false;
    try {
      const token = await this.getToken();
      if (!token) return;
      const pluginDir = getAdapterFullPath(this.app.vault.adapter, this.manifest.dir);
      const transport = await this.getTransport();
      const client = new SyncClient(
        transport,
        this.app.vault,
        this.app.fileManager,
        pluginDir,
        token,
        { ...this.settings, e2eePassword: this.e2eePassword, ownDataPath: `${this.manifest.dir}/data.json` },
        this.deletedFiles,
        async (deleted) => {
          this.deletedFiles = deleted;
          await this.savePluginData();
        },
        this.contentHashCache,
        undefined,
        undefined,
        this.selfWritePaths,
        (level, message) => this.syncDiagnosticsLog.log(level, message),
        this.lastSyncedHashStore
      );
      client.tombstoneVersions = this.tombstoneVersions;
      client.configScanVersions = this.configScanVersions;
      client.vaultIndexReady = this.app.workspace.layoutReady;
      await this.importLegacyMergeBasesOnce();
      const tombstonesBefore = Object.keys(this.deletedFiles).join("\n");
      await client.applyPushedFileChange({
        path: file.path,
        modified_at_ms: file.modifiedAtMs,
        size_bytes: file.sizeBytes,
        content_hash: file.contentHash,
        is_deleted: file.isDeleted,
      });
      if (Object.keys(this.deletedFiles).join("\n") !== tombstonesBefore) void this.savePluginData();
      // Skipped over a pending local tombstone: the next Delta decides it (the server deletes only
      // the version this device had, and sends back any other) -- soon, not whenever.
      if (client.skippedDownloadCount > 0) this.scheduleDeferredSync();
    } catch (e: unknown) {
      failed = true;
      console.error(`Failed to apply pushed change for ${file.path}:`, e);
    } finally {
      // Success doesn't pass `failed` here (see setSyncActivity's own comment) -- applying one
      // pushed file cleanly says nothing about whether some other already-flagged sync failure
      // is now resolved.
      this.setSyncActivity(false, failed ? true : undefined);
      if (this.syncQueuedSilent !== null) {
        const queuedSilent = this.syncQueuedSilent;
        this.syncQueuedSilent = null;
        this.logDebug("Running the sync that was queued while a pushed change was being applied");
        void this.syncNow(queuedSilent);
      } else {
        this.drainPendingPushes();
      }
    }
  }

  // Connect-once-configured, matching real Obsidian core Sync (confirmed via obsidian.asar
  // analysis, #14_옵시디언싱크_정렬_구현계획.md): there's no separate opt-in flag for a
  // persistent connection, no user-configurable sync interval, and no "sync on startup" toggle
  // either -- as soon as a token exists, the plugin keeps one open for as long as it stays
  // loaded, and waitForCloseOrSafetyNet()'s own periodic full sync (below) is what core's fixed
  // 30s requestSync interval already covers, replacing the old opt-in autoSync timer entirely.
  // The manual "Sync now" button/ribbon icon stays as a force-trigger -- not replaced by this.
  private startLiveUpdatesIfNeeded(): void {
    if (this.liveUpdatesLoopRunning || !this.hasStoredToken) {
      if (!this.hasStoredToken) this.setLiveConnectionState("disabled");
      return;
    }
    this.liveUpdatesLoopRunning = true;
    void this.runLiveUpdateLoop()
      .catch((e: unknown) => {
        // Not expected (the loop handles connect errors itself), but if it ever dies this way the
        // restart below keeps live sync from staying dead until Obsidian is reloaded.
        this.logDebug(`Live update loop crashed: ${errorMessage(e)}`);
      })
      .finally(() => {
        this.liveUpdatesLoopRunning = false;
        this.setLiveConnectionState("disabled");
        if (this.hasStoredToken && !this.unloading) {
          window.setTimeout(() => this.startLiveUpdatesIfNeeded(), 5000);
        }
      });
  }

  // Renders liveConnectionState to the status bar (see the field's own comment for why the
  // settings tab, not this, is the primary indicator) and refreshes the settings tab in case
  // it's currently open -- update() is Obsidian's own no-op-when-not-displayed rebuild, the same
  // mechanism the "Log in" flow above already relies on to reflect state changes made elsewhere.
  private setLiveConnectionState(state: LiveConnectionState): void {
    this.liveConnectionState = state;
    this.renderLiveStatusBar();
    this.settingTab.update();
  }

  // The "resting" state once whatever's currently in flight (a connection attempt, an active
  // sync) settles -- real Obsidian core Sync's own status model checks its persistent error flag
  // BEFORE deciding "synced" (see liveStatus.ts's own comment for the exact precedence, taken
  // straight from the shipped app), so a lingering sync failure keeps showing "error" through a
  // connection drop/reconnect cycle instead of quietly reverting to "synced" just because the
  // socket itself recovered.
  private setIdleStatus(): void {
    if (!this.hasStoredToken) {
      this.setLiveConnectionState("disabled");
      return;
    }
    this.setLiveConnectionState(this.lastSyncFailed ? "error" : "synced");
  }

  // Wraps every isSyncing mutation (previously a bare `this.isSyncing = ...`) so the status
  // indicator reacts to actual sync activity, not just connection health -- matching real
  // Obsidian core Sync's own status bar, which reflects sync operations in progress rather than
  // socket state. `failed` (only meaningful when turning activity off) feeds lastSyncFailed,
  // mirroring core's own persistent per-file error tracking closely enough for pumice's simpler
  // model: true if this sync attempt threw entirely or finished with files still failing after
  // in-sync retries, false (clearing any earlier failure) only on a fully clean sync.
  // `failed` left undefined (rather than explicitly false) leaves lastSyncFailed untouched --
  // used by applyPushedFileChange's own single-file apply below, whose success doesn't confirm
  // some OTHER already-flagged failure from a prior full sync is actually resolved.
  private setSyncActivity(active: boolean, failed?: boolean): void {
    this.isSyncing = active;
    if (active) {
      this.setLiveConnectionState("syncing");
      return;
    }
    if (failed !== undefined) this.lastSyncFailed = failed;
    this.setIdleStatus();
  }

  // Real Obsidian core Sync's status bar is icon-only, with the detailed text as a hover
  // tooltip (setTooltip) rather than inline -- confirmed via the shipped app's own
  // _updateStatusBar(), see llm-wiki/12-*.md. The settings tab's "Connection status" line stays
  // inline text (see its own comment for why: Obsidian mobile has no status bar by default).
  private renderLiveStatusBar(): void {
    if (!this.statusBarItemEl) return;
    this.statusBarItemEl.empty();
    if (!this.hasStoredToken) return;
    const { icon, labelKey, labelFallback } = describeLiveStatus(this.liveConnectionState);
    this.statusBarItemEl.addClass("pumice-live-status");
    setIcon(this.statusBarItemEl, icon);
    setTooltip(this.statusBarItemEl, t(labelKey, labelFallback), { placement: "top" });
  }

  // Keeps the shared WS transport (see wsTransport field) connected for as long as a token stays
  // configured, reconnecting with exponential backoff (+ jitter, see below) on any error.
  // getTransport() itself does the actual connect + wires onChangePush()/starts the heartbeat --
  // this loop's job is noticing a drop (via wsClosedPromise) and re-establishing it, and
  // separately forcing a periodic sync as a safety net against a lost push notification (see
  // waitForCloseOrSafetyNet()). Formerly a GET /watch SSE connection (see
  // #10_실시간_변경_알림_구현_계획.md); replaced by the same WS connection
  // syncNow()/testConnection() already use, per #11_websocket_동기화_프로토콜_설계.md.
  private async runLiveUpdateLoop(): Promise<void> {
    const INITIAL_BACKOFF_MS = 1000;
    const MAX_BACKOFF_MS = 30000;
    let backoffMs = INITIAL_BACKOFF_MS;

    while (this.hasStoredToken && !this.unloading) {
      try {
        this.setLiveConnectionState("connecting");
        await this.getTransport();
        backoffMs = INITIAL_BACKOFF_MS;
        // Local edits made while offline (and remote changes missed while the socket was down)
        // would otherwise wait for the first safety-net tick, 30s from now.
        void this.syncNow(true);

        await this.waitForCloseOrSafetyNet();
      } catch (e: unknown) {
        this.setLiveConnectionState("connecting");
        // Obsidian core's own reconnect backoff applies ±50% jitter to each attempt's delay
        // (see #14_옵시디언싱크_정렬_구현계획.md) so many clients dropped by the same event (a
        // server restart) don't all retry in lockstep -- backoffMs itself stays a clean
        // doubling sequence; only the actual delay used here is jittered.
        const delayMs = applyJitter(backoffMs);
        // Vault sharing (see 14_vault_sharing_설계.md): a PERMISSION_DENIED init failure while
        // sharedVaultOwner is set means the share is missing/revoked, not a transient network
        // problem -- still retried with the same backoff as any other failure (nothing here
        // guarantees the condition is permanent, e.g. the owner could re-invite), but the log
        // says so plainly instead of just "connection error" so it isn't mistaken for one.
        const deniedSharedVault =
          e instanceof WsTransportError && e.code === "PERMISSION_DENIED" && this.settings.sharedVaultOwner;
        const detail = deniedSharedVault
          ? `no access to ${this.settings.sharedVaultOwner}'s shared vault -- check the invite or your account's email`
          : errorMessage(e);
        this.logDebug(`Live update connection error, retrying in ${Math.round(delayMs)}ms: ${detail}`);
        await this.sleepUnlessOnline(delayMs);
        backoffMs = nextBackoffMs(backoffMs, MAX_BACKOFF_MS);
      }
    }
  }

  // Backoff sleep that ends early when the OS reports the network is back ("online") -- without
  // this a user who was offline for a while sat out up to a full (jittered) backoff after the
  // network had already recovered, which reads as "sync doesn't work after reconnecting".
  private sleepUnlessOnline(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        window.clearTimeout(timer);
        window.removeEventListener("online", done);
        resolve();
      };
      const timer = window.setTimeout(done, ms);
      window.addEventListener("online", done);
    });
  }

  // Waits until the current live connection drops, but doesn't just sleep -- every
  // LIVE_SYNC_SAFETY_NET_INTERVAL_MS while it stays up, forces a full sync regardless of
  // whether a push notification actually arrived. Mirrors Obsidian core's own Sync client
  // (`window.setInterval(this.requestSync.bind(this), 3e4)`, confirmed via obsidian.asar
  // v1.13.6 -- see #14_옵시디언싱크_정렬_구현계획.md): without this, a lost/dropped push would go
  // unnoticed until the next manual sync -- this *is* pumice's periodic-resync mechanism now
  // (the old opt-in autoSync timer was removed, see settings.ts). Runs a full syncNow() rather
  // than a cheaper incremental catch-up because pumice has no version-journal endpoint yet (see
  // #14's "저널 기반" section) -- this'll get cheaper once that lands.
  private async waitForCloseOrSafetyNet(): Promise<void> {
    while (this.wsClosedPromise) {
      const closedPromise = this.wsClosedPromise;
      const timedOut = Symbol("safety-net-timeout");
      const winner = await Promise.race([
        closedPromise.then(() => "closed" as const),
        new Promise<typeof timedOut>((resolve) => window.setTimeout(() => resolve(timedOut), LIVE_SYNC_SAFETY_NET_INTERVAL_MS)),
      ]);
      if (winner === "closed") return;
      this.logDebug("Live sync safety net: forcing a sync regardless of push activity");
      void this.syncNow(true);
    }
  }

  // Mirrors a debug message to both the live console (for watching in real time) and
  // syncDiagnosticsLog (for checking afterward -- see SyncDiagnosticsModal).
  private logDebug(message: string): void {
    console.debug(message);
    this.syncDiagnosticsLog.log("debug", message);
  }

  // Hot-reloads community plugins whose code changed as a result of this sync, instead of leaving
  // them stale until the user happens to restart Obsidian -- app.plugins.disablePlugin()/
  // enablePlugin() aren't in obsidian.d.ts's public surface, but this is the exact pair BRAT
  // (obsidian42-brat) uses for its own reloadPlugin(), which is as close to a de facto standard
  // as this ecosystem has for "make freshly-written plugin code take effect without a restart."
  // Deliberately scoped to plugins already in enabledPlugins: a plugin that just appeared from
  // another device but was never enabled on this one is left for the user to review and enable
  // themselves via Community Plugins, same as installing any other plugin -- this only refreshes
  // code the user already chose to run here, it never turns anything on for the first time.
  // See #11_플러그인_핫리로드_구현_계획.md.
  private async reloadUpdatedPlugins(pluginIds: string[]): Promise<void> {
    if (pluginIds.length === 0) return;
    const pluginsApi = (
      this.app as unknown as {
        plugins: { enabledPlugins: Set<string>; disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> };
      }
    ).plugins;

    const reloaded: string[] = [];
    for (const id of pluginIds) {
      if (!pluginsApi.enabledPlugins.has(id)) continue;
      try {
        await pluginsApi.disablePlugin(id);
        await pluginsApi.enablePlugin(id);
        reloaded.push(id);
      } catch (e: unknown) {
        this.logDebug(`Failed to hot-reload plugin "${id}" after sync: ${errorMessage(e)}`);
      }
    }

    if (reloaded.length > 0) {
      new Notice(
        t("plugins.sync.msg-plugins-reloaded", "Reloaded {{count}} updated plugin(s): {{ids}}", {
          count: reloaded.length,
          ids: reloaded.join(", "),
        })
      );
    }
  }

  private drainPendingPushes(): void {
    if (this.isSyncing || this.unloading) return;
    const next = this.pendingPushes.entries().next();
    if (next.done) return;
    const [path, file] = next.value;
    this.pendingPushes.delete(path);
    void this.applyPushedChange(file);
  }

  // A file the server just deleted (rename's old path, or a delete on another device) may be open
  // in a tab. Left alone, Obsidian keeps showing the stale note -- editing it would even recreate
  // the file and sync it right back -- so close any tab showing exactly that path.
  private closeLeavesShowing(path: string): void {
    // Collected first and detached afterwards: detaching mutates the parent's children array
    // while iterateAllLeaves is still walking it, which would skip the next leaf.
    const leaves: WorkspaceLeaf[] = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof FileView && leaf.view.file?.path === path) leaves.push(leaf);
    });
    for (const leaf of leaves) leaf.detach();
  }

  // A rename is a delete of the old path plus a create of the new one as far as the server is
  // concerned. Folders: Obsidian fires a "rename" for the folder and then one per descendant
  // (checked in the 1.15 desktop adapter's rename()), and tombstoneLocalRemoval also walks the
  // folder itself, so each file's old path is tombstoned either way.
  private handleLocalRename(newPath: string, oldPath: string, file?: TAbstractFile): void {
    delete this.deletedFiles[newPath];
    this.tombstoneLocalRemoval(oldPath, file, newPath);
    void this.savePluginData();
    this.triggerDebouncedSync();
  }

  // A user delete or rename-away of `path`. The tombstone goes out with the next Delta right away:
  // the server deletes only the version this device had (the tombstone's base_hash, or anything
  // it had synced as of syncedChangeId) and sends back any other version -- another device's
  // edit, or another device's file at this path -- as a conflict (see afterDelta). The hash store
  // isn't touched: a merge base stays until the server confirms the delete (SyncClient's 3-1), so
  // an undo/restore before that still merges normally.
  // Folders: pumice-server tracks files only, so a folder gets no tombstone; every file under it
  // is tombstoned here, without relying on Obsidian firing a per-file event (newPath: a rename,
  // whose folder object already carries the new paths).
  private tombstoneLocalRemoval(path: string, file?: TAbstractFile, newPath?: string): void {
    const removed: Array<[string, TFile | undefined]> = [];
    this.collectRemoval(path, file, newPath, removed);
    // An ignored path is never synced: no tombstone (one would wait forever, then go out the
    // moment the path is un-ignored).
    const ownDataPath = `${this.manifest.dir}/data.json`;
    this.tombstone(removed.filter(([p]) => !isIgnoredPath(p, { ...this.settings, ownDataPath }, this.app.vault.configDir)));
  }

  private collectRemoval(path: string, file: TAbstractFile | undefined, newPath: string | undefined, removed: Array<[string, TFile | undefined]>): void {
    if (file instanceof TFolder) {
      const base = newPath ?? path;
      const walk = (folder: TFolder): void => {
        for (const child of folder.children) {
          if (child instanceof TFolder) {
            walk(child);
            continue;
          }
          // Only children already under the folder's (new) path: anything else would give a
          // garbled old path, and clear an unrelated tombstone.
          if (!child.path.startsWith(`${base}/`)) continue;
          if (newPath !== undefined) delete this.deletedFiles[child.path];
          const childOld = path + child.path.slice(base.length);
          // Always (re-)stamped: a delete made mid-sync must differ from the tombstone the
          // running Delta sent (see SyncClient.deletedMidSync).
          removed.push([childOld, child instanceof TFile ? child : undefined]);
        }
      };
      walk(file);
      return;
    }
    removed.push([path, file instanceof TFile ? file : undefined]);
  }

  // Tombstones each path, and records the deleted version with it: the hash cache's entry for
  // exactly that file version (same path, mtime and size -- the file object still carries its
  // stat; for a rename it's the same file at its new path), from this vault's cache or, right
  // after the upgrade, the pre-0.0.39 shared one. Looked up together (a folder: one read) and
  // saved once. Sent as each tombstone's local_hash.
  private tombstone(removed: Array<[string, TFile | undefined]>): void {
    const pending: Array<{ path: string; stamp: number; mtime: number; size: number }> = [];
    for (const [path, file] of removed) {
      const stamp = Date.now();
      this.deletedFiles[path] = stamp;
      delete this.tombstoneVersions[path];
      if (file?.stat) pending.push({ path, stamp, mtime: file.stat.mtime, size: file.stat.size });
    }
    if (pending.length === 0) return;
    const lookup = (async () => {
      try {
        const paths = pending.map((p) => p.path);
        const found = await this.contentHashCache.getMany(paths);
        const matches = (e: CachedHash | undefined, p: (typeof pending)[number]): e is CachedHash => !!e && e.mtime === p.mtime && e.size === p.size;
        const misses = pending.filter((p) => !matches(found.get(p.path), p)).map((p) => p.path);
        // The old shared cache only until a full sync has filled this vault's own.
        const legacy = misses.length > 0 && !this.legacyHashCacheRetired ? await this.readLegacyHashCache(misses) : new Map<string, CachedHash>();
        let recorded = false;
        for (const p of pending) {
          const entry = matches(found.get(p.path), p) ? found.get(p.path) : legacy.get(p.path);
          // Still the same tombstone (not cleared or re-made meanwhile).
          if (!matches(entry, p) || this.deletedFiles[p.path] !== p.stamp) continue;
          this.tombstoneVersions[p.path] = { ...entry, stamp: p.stamp };
          recorded = true;
        }
        if (recorded) await this.savePluginData();
      } catch (e: unknown) {
        this.logDebug(`Couldn't record deleted versions: ${errorMessage(e)}`);
      }
    })();
    // A sync waits for these (see syncNow): a delete right before it still carries its version.
    this.pendingVersionLookups.add(lookup);
    void lookup.finally(() => this.pendingVersionLookups.delete(lookup));
  }

  private pruneTombstoneVersions(): Record<string, TombstoneVersion> {
    for (const p of Object.keys(this.tombstoneVersions)) if (!(p in this.deletedFiles)) delete this.tombstoneVersions[p];
    return this.tombstoneVersions;
  }

  readLegacyHashCache(paths: string[]): Promise<Map<string, CachedHash>> {
    return ContentHashCache.readLegacy(paths);
  }

  // The stores became per-vault in 0.0.39: once, before the first sync, this vault's merge bases
  // are copied from the old shared store -- for its own files and pending deletes only (other
  // vaults' entries stay out). Without them, pending deletes would carry no base_hash and be
  // refused, and files edited on both sides would lose their 3-way merge base.
  // Before the first sync -- and before applying any push, since a catch-up push burst can arrive
  // first. Shared by concurrent callers; tried again later if the store wasn't usable.
  private importLegacyMergeBasesOnce(): Promise<void> {
    if (this.legacyMergeBasesImported || this.legacyImportUnavailable) return Promise.resolve();
    this.legacyMergeBasesImport ??= (async () => {
      // Not before the vault is indexed: getFiles() is partial until then, and a catch-up push
      // can arrive that early.
      await new Promise<void>((resolve) => this.app.workspace.onLayoutReady(() => resolve()));
      const configPrefix = `${this.app.vault.configDir}/`;
      const paths = new Set<string>([
        ...this.app.vault.getFiles().map((f) => f.path),
        ...Object.keys(this.deletedFiles),
        ...Object.keys(this.lastKnownPluginPaths),
      ]);
      // Config-dir files (community-plugins.json etc.) aren't in vault.getFiles() but have merge
      // bases too.
      // The old store held one entry per path for every vault (last writer won), so a path two
      // vaults share can come with the other vault's base. Nothing in it tells them apart; it
      // fails safe: an in-sync file's base is corrected by the backfill after the first Delta, and
      // a pending delete carrying the wrong one is refused by the server (that file comes back
      // and the user is told) -- never a delete of a version this vault didn't have.
      // And dot-folder paths (outside the index, but files there can have merge bases too).
      const keep = (p: string): boolean => paths.has(p) || p.startsWith(configPrefix) || p.split("/").some((seg) => seg.startsWith("."));
      try {
        const copied = await this.lastSyncedHashStore.importLegacy("pumice-last-synced-hash", keep);
        if (copied === -2) {
          this.legacyImportFailures++;
          if (this.legacyImportFailures >= 3) {
            this.legacyImportUnavailable = true;
            this.logDebug("Couldn't read the pre-0.0.39 merge-base store 3 times; not trying again this session");
          } else {
            this.logDebug("Couldn't read the pre-0.0.39 merge-base store; trying again next sync");
          }
        } else if (copied < 0) {
          this.legacyImportUnavailable = true;
          this.logDebug("Merge-base store couldn't be opened; the pre-0.0.39 import will retry after a restart");
        }
        else this.logDebug(`Imported ${copied} merge base(s) from the pre-0.0.39 shared store`);
        if (copied >= 0) {
          this.legacyMergeBasesImported = true;
          await this.savePluginData();
        }
      } catch (e: unknown) {
        this.logDebug(`Importing pre-0.0.39 merge bases failed: ${errorMessage(e)}`);
      } finally {
        this.legacyMergeBasesImport = null;
      }
    })();
    return this.legacyMergeBasesImport;
  }

  private cursorScopeNow(): string {
    const synced: Record<string, unknown> = {
      host: this.settings.serverHost,
      port: this.settings.serverPort,
      tls: this.settings.useTls,
      user: this.settings.userName,
      owner: this.settings.sharedVaultOwner,
      vault: this.app.vault.getName(),
    };
    for (const [k, v] of Object.entries(this.settings)) {
      if (k === "ignorePatterns" || (k.startsWith("sync") && typeof v === "boolean")) synced[k] = v;
    }
    return JSON.stringify(synced, Object.keys(synced).sort());
  }

  private async afterDelta(client: SyncClient): Promise<void> {
    // Only from a Delta that ran: otherwise the client's are still its empty defaults.
    if (client.deltaCompleted && client.configScanVersions !== this.configScanVersions) {
      this.configScanVersions = client.configScanVersions;
      void this.savePluginData();
    }
    // A completed Delta's scan put every current file into this vault's own hash cache.
    if (client.deltaCompleted && !this.legacyHashCacheRetired) {
      this.legacyHashCacheRetired = true;
      void this.savePluginData();
    }
    if (client.newSyncedChangeId !== undefined && (client.newSyncedChangeId !== this.syncedChangeId || client.newSyncedChangeStamp !== this.syncedChangeStamp)) {
      this.syncedChangeId = client.newSyncedChangeId;
      this.syncedChangeStamp = client.newSyncedChangeStamp;
      void this.savePluginData();
    }
    // Only those actually restored -- the server's version written there and still there: one
    // whose download failed (or never ran in a retried attempt) comes up again next sync, and one
    // the user re-created mid-sync isn't that version.
    const restored: string[] = [];
    for (const p of client.rejectedDeletions) {
      if (client.failedDownloadPaths.has(p) || !client.adoptedServerPaths.has(p)) continue;
      if (this.app.vault.getAbstractFileByPath(p) || (await this.app.vault.adapter.exists(p).catch(() => false))) restored.push(p);
    }
    if (restored.length > 0) {
      const paths = restored;
      const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5})` : "");
      new Notice(
        t(
          "plugins.sync.msg-delete-rejected",
          "Not deleted on the server -- changed on another device since this one last synced, so that version was restored: {{paths}}",
          { paths: shown }
        )
      );
      this.syncDiagnosticsLog.log("warn", `Server refused deletes (changed elsewhere): ${paths.join(", ")}`);
    }
    this.notifyUnstorablePaths(client);
  }

  // Told once per distinct set: the same paths come back on every sync until renamed.
  private notifiedUnstorable = "";

  private notifyUnstorablePaths(client: SyncClient): void {
    const paths = [...client.unstorablePaths].sort();
    const key = paths.join("\n");
    if (key === this.notifiedUnstorable) return;
    this.notifiedUnstorable = key;
    if (paths.length === 0) return;
    const shown = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` (+${paths.length - 5})` : "");
    new Notice(
      t("plugins.sync.msg-paths-not-storable", "Not synced -- the server can't store these paths (rename them): {{paths}}", { paths: shown })
    );
    this.syncDiagnosticsLog.log("warn", `Server can't store these paths (not synced): ${paths.join(", ")}`);
  }

  // Names this vault's IndexedDB stores apart from other vaults' (the database namespace is shared
  // by every vault open in the app). app.appId isn't in the public API but is what core itself
  // uses for this; the vault name is the fallback.
  private storeScope(): string {
    const appId = (this.app as unknown as { appId?: string }).appId;
    if (appId) return appId;
    // Fallback: an id kept in this vault's own plugin data -- not the vault's name or path, which
    // aren't unique (two "Notes" vaults) and change on a rename or move (the store would be lost).
    return `store-${this.storeId}`;
  }

  private handleLocalCreate(path: string): void {
    delete this.deletedFiles[path];
    void this.savePluginData();
    this.triggerDebouncedSync();
  }

  // The connection is (re)established. Pushes parked across a failed deferred sync aren't recovered
  // by live pushes alone -- schedule the sync that absorbs them.
  handleTransportReady(latestChangeId: number): void {
    this.lastKnownChangeId = latestChangeId;
    void this.savePluginData();
    if (this.parkedPushes.size > 0) this.scheduleDeferredSync();
  }

  private scheduleDeferredSync(): void {
    if (this.deferredSyncTimer !== null || this.unloading) return;
    this.deferredSyncTimer = window.setTimeout(() => {
      this.deferredSyncTimer = null;
      if (!this.unloading) void this.syncNow(true);
    }, DEFERRED_SYNC_DELAY_MS);
  }

  // A user-initiated delete (sync's own deletions are filtered out by the caller) -- see
  // tombstoneLocalRemoval.
  private handleLocalDelete(file: TAbstractFile): void {
    this.tombstoneLocalRemoval(file.path, file);
    void this.savePluginData();
    this.triggerDebouncedSync();
  }

  triggerDebouncedSync(): void {
    // Nothing may be armed after onunload() -- it couldn't be cleared any more.
    if (this.unloading) return;
    // Guards on a token being configured at all, not a removed "autoSync" opt-in flag -- prompt
    // upload of local edits is always on now (matching real Obsidian core, see
    // startLiveUpdatesIfNeeded's own comment), this just avoids spamming a "No sync token is
    // set" notice on every edit before the user has ever logged in.
    if (!this.hasStoredToken) return;

    if (this.debounceTimer) {
      window.clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = window.setTimeout(() => {
      void this.syncNow(true);
    }, 3000); // run after a 3-second debounce delay
  }

}
