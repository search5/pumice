import { TFile, Vault, FileManager, Notice, requestUrl, TFolder } from "obsidian";
import { merge as mergeDiff3 } from "node-diff3";
import { ContentHashCache } from "./contentHashCache";
import type { LastSyncedHashStore } from "./lastSyncedHashStore";
import { isTextFilePath } from "./textFileTypes";
import { isMergeableConfigJson, mergeConfigJson } from "./jsonConfigMerge";
import { isServerMtimePinnedPath, resolveReportedMtime } from "./serverMtimePin";
import type { CachedHash } from "./contentHashCache";
import { isIgnoredPath } from "./ignoreRule";
import { errorMessage } from "./errorMessage";

// A deleted file's version, recorded with its tombstone (stamp: that tombstone's value -- it says
// nothing about a later tombstone at the same path).
export type TombstoneVersion = CachedHash & { stamp?: number };
import { mapWithConcurrency } from "./concurrency";
import type { SyncPluginSettings } from "./settings";
import { t } from "./i18n";
import { buildPluginSnapshot, detectRemovedPluginPaths, filterSyncablePluginPaths } from "./pluginSync";
import { derivePluginIdsFromPaths } from "./pluginReload";
import { groupIntoBatches, runBatchedDownloads } from "./batching";
import type { HistoryVersionEntry, PurgeResult, RemoteFileMetaWire, SyncTransport, VaultSize } from "./syncTransport";

// e2eePassword isn't part of SyncPluginSettings itself (it lives in app.secretStorage, see
// tokenStore.ts) -- callers splice it in when constructing a SyncClient, so this is the actual
// runtime shape of the settings object this class works with.
// ownDataPath: this plugin's own data.json (vault-relative) -- never synced, see isIgnored.
type ClientSettings = SyncPluginSettings & { e2eePassword: string; ownDataPath?: string };

export interface SyncResult {
  uploaded: number;
  downloaded: number;
  deleted: number;
  failed: number;
  // Plugin ids touched by this sync's downloads/deletions (e.g. another device published a newer
  // version) -- main.ts hot-reloads whichever of these are already enabled on this device instead
  // of leaving them stale until the next restart. See #11_플러그인_핫리로드_구현_계획.md.
  updatedPluginIds: string[];
}

// Reported by internalSync() so callers (main.ts's syncNow()) can show progress instead of just a
// start/end Notice -- "done" counts items processed within the current phase, not overall.
export type SyncProgressPhase = "scan" | "upload" | "download";
export type SyncProgressCallback = (info: { phase: SyncProgressPhase; done: number; total: number }) => void;

// Reported by sync() on each retry after a failed internalSync() attempt, so callers can fold the
// retry status into their own UI (e.g. main.ts's syncNow() updates its progress Notice in place)
// instead of a separate hardcoded Notice popping up on top of it.
export type SyncRetryCallback = (info: { delayMs: number; retriesLeft: number }) => void;

// Mirrors the same debug/warn diagnostics main.ts's own logDebug() persists (in-sync retry
// attempts, files still failing after retries) into the caller's SyncDiagnosticsLog -- kept as a
// plain callback (like onProgress/onRetry above) rather than importing SyncDiagnosticsLog
// directly, so this class stays decoupled from Obsidian's App/local-storage specifics.
export type SyncLogCallback = (level: "debug" | "warn", message: string) => void;

// Re-exported for callers that imported it from here before the 2026-08 WS history migration
// follow-up moved the actual definition to syncTransport.ts (see that file's own comment).
export type { HistoryVersionEntry } from "./syncTransport";

// Optional per-file frontmatter overrides publishFile() forwards to the server as obs-* headers
// (see 19_permalink_지원.md / 20_description_image_지원.md /
// 22_aliases_리다이렉트_및_파비콘_자동감지.md) -- grouped into one options object rather than
// positional params since a third field (image) already made positional args unreadable.
export interface PublishFileMeta {
  permalink?: string | null;
  description?: string | null;
  image?: string | null;
  aliases?: string[] | null;
}

// First batch of real Obsidian Publish's "Change site options" dialog (~20 settings total, see
// 24_사이트_옵션_다이얼로그_실제_옵시디언과_비교.md) -- the rest (graph/outline/backlinks/
// custom domain/collaboration) need real new site features, not just a stored value, so they're
// deferred (see 25_사이트_옵션_1차_구현.md). showSearch/showNavigation/slidingWindowMode were
// each added once their feature landed (28_실제_아키텍처_전환_Phase1_노트본문.md's Phase 3/5) --
// same "add the option when its feature exists" pattern as custom domain unblocking
// googleAnalytics/publish.js (26_커스텀_도메인_지원.md). navigationOrdering/
// navigationHiddenItems are settable via this same API (used server-side to build the
// navigation sidebar) but have no dedicated "Customize sidebar" drag-and-drop UI here yet --
// real Obsidian's own version of that is a separate sub-dialog, out of scope for this phase.
// defaultTheme/showThemeToggle (see 33_실제_아키텍처_전환_테마_전환.md) -- defaultTheme is
// "light" | "dark" | "system", not a boolean (real Obsidian's own dropdown has three options).
// googleAnalytics is included here because it's settable via this same API, but the server
// deliberately never renders it (same custom-domain precondition as publish.js).
export interface PublishSiteOptions {
  siteName: string;
  indexFile: string;
  logo: string;
  noindex: boolean;
  hideTitle: boolean;
  readableLineLength: boolean;
  strictLineBreaks: boolean;
  googleAnalytics: string;
  showSearch: boolean;
  showNavigation: boolean;
  slidingWindowMode: boolean;
  navigationOrdering: string[];
  navigationHiddenItems: string[];
  defaultTheme: "light" | "dark" | "system";
  showThemeToggle: boolean;
}

// Real Obsidian's apiCustomUrl(url, redirect) response shape (see 26_커스텀_도메인_지원.md).
export interface CustomDomainConfig {
  url: string;
  redirect: boolean;
}

// Site collaboration (see 36_실제_아키텍처_전환_Site_collaboration.md) -- identifies a Publish
// site that isn't this account's own vault, for the publish-list/upload/remove/download methods
// below to act on as an accepted collaborator instead of the caller's own vault.
export interface RemoteSite {
  owner: string;
  vaultId: string;
}

// The four helpers below try the Vault API first, and only fall back to the Adapter API for paths
// outside the vault index (config files like .obsidian/bookmarks.json — not picked up as a TFile,
// so the Vault API has no way to reach them at all). This follows Obsidian's official plugin
// guidelines ("prefer the Vault API over the Adapter API"), falling back to Adapter only where the
// Vault API genuinely doesn't support it (unavoidable cases).
async function existsByPath(vault: Vault, path: string): Promise<boolean> {
  if (vault.getAbstractFileByPath(path)) return true;
  return vault.adapter.exists(path);
}

async function readBinaryByPath(vault: Vault, path: string): Promise<ArrayBuffer> {
  const file = vault.getAbstractFileByPath(path);
  if (file instanceof TFile) return vault.readBinary(file);
  return vault.adapter.readBinary(path);
}

async function statByPath(vault: Vault, path: string): Promise<{ mtime: number; size: number } | null> {
  const file = vault.getAbstractFileByPath(path);
  if (file instanceof TFile) return { mtime: file.stat.mtime, size: file.stat.size };
  return vault.adapter.stat(path);
}

// mtime is passed via Obsidian's own DataWriteOptions (public API, works identically on desktop and
// mobile) rather than a raw fs call, so this is the only place a downloaded file's mtime ever gets
// set -- and it happens atomically as part of the same write Obsidian already knows about, so
// TFile.stat reflects it immediately afterward (no separate out-of-band step that could go stale).
// A path with a segment starting with "." (".stversions/a.md", "notes/.hidden/x.md"): Obsidian
// never indexes those, so they're only reachable through the adapter.
function hasDotSegment(path: string): boolean {
  return path.split("/").some((seg) => seg.startsWith("."));
}

async function writeBinaryByPath(vault: Vault, path: string, data: ArrayBuffer, mtime?: number): Promise<void> {
  const options = mtime !== undefined ? { mtime } : undefined;
  const file = vault.getAbstractFileByPath(path);
  if (file instanceof TFile) {
    await vault.modifyBinary(file, data, options);
    return;
  }
  try {
    await vault.createBinary(path, data, options);
  } catch {
    await vault.adapter.writeBinary(path, data, options);
  }
}

async function ensureFolder(vault: Vault, dirPath: string): Promise<void> {
  if (!dirPath || vault.getAbstractFileByPath(dirPath)) return;
  try {
    await vault.createFolder(dirPath);
  } catch {
    /* Ignore if it already exists (e.g. created concurrently) */
  }
}

// vault.createFolder() (used by ensureFolder above) is the Vault API, which has never been
// exercised against nested config-dir paths like .obsidian/plugins/<id>/ -- bookmarks.json never
// needed folder creation since its parent (.obsidian) always already exists. This walks the
// Adapter API instead (vault.adapter.mkdir, 1.7.2+), level by level with an exists() check before
// each mkdir, so it's correct regardless of whether a given platform's mkdir() creates
// intermediate directories or only the immediate one.
async function ensureConfigFolder(vault: Vault, dirPath: string): Promise<void> {
  if (!dirPath) return;
  const parts = dirPath.split("/").filter((p) => p.length > 0);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (await vault.adapter.exists(current)) continue;
    try {
      await vault.adapter.mkdir(current);
    } catch {
      /* Ignore if it already exists (e.g. created concurrently) */
    }
  }
}

// Slash-based file path utilities
const pathUtil = {
  join(...parts: string[]): string {
    return parts.map(p => p.trim().replace(/^\/+|\/+$/g, "")).filter(p => p.length > 0).join("/");
  },
  dirname(filePath: string): string {
    const parts = filePath.split("/");
    parts.pop();
    return parts.join("/");
  },
  basename(filePath: string, ext?: string): string {
    const parts = filePath.split("/");
    let base = parts.pop() || "";
    if (ext && base.endsWith(ext)) {
      base = base.substring(0, base.length - ext.length);
    }
    return base;
  },
  extname(filePath: string): string {
    const parts = filePath.split(".");
    return parts.length > 1 ? "." + parts.pop() : "";
  }
};

// SHA-256 helper using the browser's standard Web Crypto API
async function sha256(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
}

// Keeps a persisted log message (see SyncLogCallback) readably short even when a batch of dozens
// or hundreds of paths fails at once.
function formatPathList(paths: string[]): string {
  const MAX_SHOWN = 5;
  const shown = paths.slice(0, MAX_SHOWN).join(", ");
  return paths.length > MAX_SHOWN ? `${shown}, and ${paths.length - MAX_SHOWN} more` : shown;
}

export class SyncClient {
  private transport: SyncTransport;
  private vault: Vault;
  private fileManager: FileManager;
  private pluginDir: string;
  private token: string;
  private settings: ClientSettings;
  private deletedFiles: Record<string, number>;
  private updateDeletedFiles: (deleted: Record<string, number>) => Promise<void>;
  private hashCache?: ContentHashCache;
  private lastSyncedHashStore?: LastSyncedHashStore;
  // Set once a Delta came back and its deletions were reconciled (step 3-1/3-2) -- even if sync()
  // throws on a later step. main.ts treats queued pushes as covered from then on.
  public deltaCompleted = false;
  // In: the server change id as of this device's last full sync that applied everything (0 if
  // none) -- sent with every Delta so the server can tell which versions this device has seen.
  public syncedChangeId = 0;
  public syncedChangeStamp: number | undefined;
  // Out: the server's change id as of this sync's Delta, set only if this sync then applied
  // everything it was told to (main.ts persists it as the next syncedChangeId).
  public newSyncedChangeId: number | undefined;
  public newSyncedChangeStamp: number | undefined;
  // Out: tombstones the server refused -- its version there isn't the one this device had
  // (another device changed it, or put its own file there). The server sent that version back.
  // Collected across every attempt of a retried sync().
  public rejectedDeletions = new Set<string>();
  // Out: local files the server said it can't store (its rejectedPaths) -- they never sync until
  // renamed. Collected across every attempt of a retried sync().
  public unstorablePaths = new Set<string>();
  // The tombstones the current Delta actually sent (path -> timestamp). A tombstone that differs
  // from this was added (or re-stamped) after the Delta: the user deleted/renamed that path
  // mid-sync, and neither an upload ack nor a download may undo it. Empty outside a full sync, so
  // a pushed download also leaves any pending local tombstone alone.
  private sentTombstones = new Map<string, number>();
  // Paths whose download was accepted but deliberately not written (see checkRemovedMidSync) -- a
  // set, so a file in a batch that's retried counts once.
  private skippedDownloadPaths = new Set<string>();
  // Downloads accepted without writing anything because the local copy already had the content.
  private unchangedDownloadPaths = new Set<string>();
  // For the caller of a pushed change: it was skipped and needs a full sync to settle.
  public get skippedDownloadCount(): number {
    return this.skippedDownloadPaths.size;
  }
  // Out: paths a download wrote the server's version to as-is (across every attempt of sync()).
  public adoptedServerPaths = new Set<string>();
  // In (main.ts keeps and persists it): per pending tombstone, the cache entry of exactly the
  // version that was deleted (recorded when the delete happened) -- sent as the tombstone's
  // local_hash, so the server deletes that version even when this device has no merge base for
  // the path, or a wrong one.
  public tombstoneVersions: Record<string, TombstoneVersion> = {};
  // In/out (main.ts persists it): each config-dir file's version as of the last scan -- no vault
  // event fires when one is removed, so the scan that notices the removal names this version as
  // the tombstone's local_hash.
  public configScanVersions: Record<string, TombstoneVersion> = {};
  // In: the vault is indexed (Obsidian's layout is ready). Before that a file on disk can just not
  // be indexed yet; after, one still missing from the index is a file Obsidian doesn't index.
  public vaultIndexReady = false;
  // Paths this sync accepted but couldn't fully apply (a conflict copy that couldn't be written, a
  // server deletion that couldn't be applied): not failures -- a retry would only hit them again --
  // but this device hasn't seen those versions, so the synced change cursor stays put.
  private cursorBlockers = new Set<string>();
  // True while internalSync() runs; false for a pushed single-file change (see skipDeletedMidSync).
  private inFullSync = false;
  // Paths whose download still failed after the in-sync retries (last sync) -- main.ts keeps the
  // queued pushes for them instead of treating them as covered by the Delta.
  public failedDownloadPaths = new Set<string>();
  // Why each path's download last failed, and which path+reason lines were already logged (this sync).
  private downloadFailureReasons = new Map<string, string>();
  private downloadFailuresLogged = new Set<string>();
  // What uploadFileBatch actually sent per path: the scan's hash can be stale (a ContentHashCache
  // hit, then the file changed before the upload re-read it).
  private uploadedHashByPath = new Map<string, string>();
  private onProgress?: SyncProgressCallback;
  private onRetry?: SyncRetryCallback;
  private lastProgressReportAt = 0;
  private e2eeKeyCache: CryptoKey | null = null;
  // Paths this sync is currently writing to the vault itself (downloads, tombstone deletes) --
  // shared with the plugin's vault event listeners (see main.ts) so a write this sync performs
  // doesn't get misread as a fresh local edit and queue a needless follow-up sync. Populated only
  // for the duration of each individual write, not the whole sync, so a genuine concurrent edit to
  // a different file is never suppressed.
  private selfWritePaths: Set<string>;
  private onLog?: SyncLogCallback;
  // Raw (unfiltered by ignorePatterns) .obsidian/plugins/** paths seen on the last successful
  // sync -- diffed against the current listing each scan to synthesize deletion tombstones for
  // plugin removals, since vault.on("delete", ...) never fires for config-dir paths. See
  // #7_플러그인_동기화_구현_계획.md.
  private lastKnownPluginPaths: Record<string, number>;
  private updateLastKnownPluginPaths?: (paths: Record<string, number>) => Promise<void>;

  private async getE2eeKey(): Promise<CryptoKey> {
    if (this.e2eeKeyCache) {
      return this.e2eeKeyCache;
    }
    const vaultId = this.vault.getName();
    const encoder = new TextEncoder();
    const salt = encoder.encode("obsidian-sync-salt-" + vaultId);
    const password = this.settings.e2eePassword || "";

    // Derive the E2EE AES-GCM 256 key using PBKDF2
    const baseKey = await crypto.subtle.importKey(
      "raw",
      encoder.encode(password),
      "PBKDF2",
      false,
      ["deriveKey"]
    );

    this.e2eeKeyCache = await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: salt,
        iterations: 100000,
        hash: "SHA-256"
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );

    return this.e2eeKeyCache;
  }

  private async encryptData(plainBuffer: ArrayBuffer, key: CryptoKey): Promise<ArrayBuffer> {
    const plainHash = await crypto.subtle.digest("SHA-256", plainBuffer);
    const iv = new Uint8Array(plainHash).slice(0, 12);

    const encrypted = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: iv,
        tagLength: 128
      },
      key,
      plainBuffer
    );

    // encrypted = ciphertext + tag (16 bytes)
    // Packed as (12b IV + 16b tag + ciphertext) to stay compatible with the existing desktop client format
    const encryptedBytes = new Uint8Array(encrypted);
    const tag = encryptedBytes.slice(-16);
    const ciphertext = encryptedBytes.slice(0, -16);

    const result = new Uint8Array(12 + 16 + ciphertext.length);
    result.set(iv, 0);
    result.set(tag, 12);
    result.set(ciphertext, 28);

    return result.buffer;
  }

  private async decryptData(encryptedBuffer: ArrayBuffer, key: CryptoKey): Promise<ArrayBuffer> {
    if (encryptedBuffer.byteLength < 28) {
      throw new Error("Invalid encrypted buffer size");
    }
    const encryptedBytes = new Uint8Array(encryptedBuffer);
    const iv = encryptedBytes.slice(0, 12);
    const tag = encryptedBytes.slice(12, 28);
    const ciphertext = encryptedBytes.slice(28);

    // Recombined as ciphertext + tag (16 bytes) for Web Crypto's decrypt API
    const dataToDecrypt = new Uint8Array(ciphertext.length + 16);
    dataToDecrypt.set(ciphertext, 0);
    dataToDecrypt.set(tag, ciphertext.length);

    return crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv,
        tagLength: 128
      },
      key,
      dataToDecrypt
    );
  }

  // Fingerprints the current E2EE password so cached wire hashes (ContentHashCache.getWireHash)
  // can detect a password change and refuse to reuse ciphertext hashes computed under the old key.
  // "" without E2EE.
  private async currentKeyFingerprint(): Promise<string> {
    return this.settings.enableE2EE && this.settings.e2eePassword ? this.getKeyFingerprint() : "";
  }

  private async getKeyFingerprint(): Promise<string> {
    const password = this.settings.e2eePassword || "";
    return sha256(new TextEncoder().encode(password).buffer);
  }

  private async getFileMetadataFromBuffer(arrayBuffer: ArrayBuffer, path?: string): Promise<{ size: number; hash: string; buffer: ArrayBuffer }> {
    if (this.settings.enableE2EE && this.settings.e2eePassword && !(path && this.isServerMerged(path))) {
      const key = await this.getE2eeKey();
      const encrypted = await this.encryptData(arrayBuffer, key);
      const hash = await sha256(encrypted);
      return { size: encrypted.byteLength, hash: hash, buffer: encrypted };
    } else {
      const hash = await sha256(arrayBuffer);
      return { size: arrayBuffer.byteLength, hash: hash, buffer: arrayBuffer };
    }
  }

  constructor(
    transport: SyncTransport,
    vault: Vault,
    fileManager: FileManager,
    pluginDir: string,
    token: string,
    settings: ClientSettings,
    deletedFiles: Record<string, number>,
    updateDeletedFiles: (deleted: Record<string, number>) => Promise<void>,
    hashCache?: ContentHashCache,
    onProgress?: SyncProgressCallback,
    onRetry?: SyncRetryCallback,
    selfWritePaths?: Set<string>,
    onLog?: SyncLogCallback,
    lastSyncedHashStore?: LastSyncedHashStore,
    lastKnownPluginPaths?: Record<string, number>,
    updateLastKnownPluginPaths?: (paths: Record<string, number>) => Promise<void>
  ) {
    this.transport = transport;
    this.vault = vault;
    this.fileManager = fileManager;
    this.pluginDir = pluginDir;
    this.token = token;
    this.settings = settings;
    this.deletedFiles = deletedFiles;
    this.updateDeletedFiles = updateDeletedFiles;
    this.hashCache = hashCache;
    this.onProgress = onProgress;
    this.onRetry = onRetry;
    this.selfWritePaths = selfWritePaths ?? new Set<string>();
    this.onLog = onLog;
    this.lastSyncedHashStore = lastSyncedHashStore;
    this.lastKnownPluginPaths = lastKnownPluginPaths ?? {};
    this.updateLastKnownPluginPaths = updateLastKnownPluginPaths;
  }

  // Always reports the final item of a phase (done === total) so the UI never gets stuck showing a
  // stale count; otherwise throttled to a few times a second so mapWithConcurrency's per-file
  // callbacks don't turn into a per-file Notice DOM update on large vaults.
  private reportProgress(phase: SyncProgressPhase, done: number, total: number): void {
    if (!this.onProgress) return;
    const now = Date.now();
    if (done !== total && now - this.lastProgressReportAt < 150) return;
    this.lastProgressReportAt = now;
    this.onProgress({ phase, done, total });
  }

  private async calculateHash(file: TFile): Promise<string> {
    const arrayBuffer = await this.vault.readBinary(file);
    return sha256(arrayBuffer);
  }

  // Routes to ensureConfigFolder (Adapter-based, see its comment) for paths under the vault's
  // config dir -- e.g. a newly-downloaded .obsidian/plugins/<id>/main.js whose folder doesn't
  // exist locally yet -- and to the regular Vault-API-based ensureFolder for everything else.
  private async ensureFolderForPath(filePath: string): Promise<void> {
    const dir = pathUtil.dirname(filePath);
    const configDir = this.vault.configDir;
    if (dir === configDir || dir.startsWith(`${configDir}/`)) {
      await ensureConfigFolder(this.vault, dir);
    } else {
      await ensureFolder(this.vault, dir);
    }
  }

  // Marks `path` as a self-write for the duration of `action` -- vault.on() fires synchronously as
  // part of the write itself (before the awaited promise resolves), so adding the path before
  // calling `action` guarantees the plugin's event listener sees it in `selfWritePaths` when it
  // checks. Removed again in `finally` so the window stays as narrow as the write itself.
  private async writeSelfPath<T>(path: string, action: () => Promise<T>): Promise<T> {
    this.selfWritePaths.add(path);
    try {
      return await action();
    } finally {
      this.selfWritePaths.delete(path);
    }
  }

  // bookmarks.json / community-plugins.json are merged by the server (config_merge.py), never here.
  // The server can only merge what it can read, so these two files are deliberately NOT end-to-end
  // encrypted even when E2EE is on (they hold bookmarks and plugin ids, never note content).
  private isServerMerged(path: string): boolean {
    return isServerMtimePinnedPath(path, this.vault.configDir);
  }

  private e2eeEnabled(): boolean {
    return !!(this.settings.enableE2EE && this.settings.e2eePassword);
  }

  // Decrypts E2EE data, except a server-merged config file that is already plaintext JSON (what is
  // stored now). Copies stored encrypted before this exemption existed still decrypt normally.
  private async decryptUnlessPlainConfig(path: string, data: ArrayBuffer): Promise<ArrayBuffer> {
    if (!this.e2eeEnabled()) return data;
    if (this.isServerMerged(path)) {
      try {
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
        return data;
      } catch {
        // not plaintext JSON -- an old encrypted copy, decrypted below
      }
    }
    return this.decryptData(data, await this.getE2eeKey());
  }

  // True when a server-merged file has local content the server has not seen yet (never synced,
  // or its hash differs from the last one confirmed in sync).
  private async hasUnsyncedLocalEdit(path: string): Promise<boolean> {
    if (!(await existsByPath(this.vault, path))) return false;
    const lastSynced = await this.lastSyncedHashStore?.get(path);
    if (!lastSynced) return true;
    return (await sha256(await readBinaryByPath(this.vault, path))) !== lastSynced;
  }

  // For bookmarks.json / community-plugins.json: when the local content is exactly what the server
  // has, the local file's own mtime is set to the server's stored mtime (see serverMtimePin.ts),
  // and that mtime is what gets reported. Returns the mtime to report.
  private async reportedMtime(path: string, localHash: string, localMtime: number, data: ArrayBuffer): Promise<number> {
    if (!isServerMtimePinnedPath(path, this.vault.configDir)) return localMtime;
    try {
      const entry = (await this.lastSyncedHashStore?.getEntry(path)) ?? null;
      const mtime = resolveReportedMtime(entry, localHash, localMtime);
      if (mtime === localMtime) return localMtime;
      // Rewrites the identical bytes with the server's mtime. Skipped if the file changed since it
      // was read (a concurrent edit must never be overwritten with this stale copy); a failed
      // write still reports the server mtime -- the content is the server's either way.
      const current = await this.vault.adapter.stat(path);
      if (current && current.mtime === localMtime) {
        await this.writeSelfPath(path, () => this.vault.adapter.writeBinary(path, data, { mtime }));
      } else {
        return localMtime;
      }
      return mtime;
    } catch {
      return localMtime;
    }
  }

  /**
   * Paths an option turns off: bookmarks (syncBookmarks), everything under plugins/ plus
   * community-plugins.json (syncPlugins) and each plugin's data.json (syncPluginData). The local
   * scan already leaves them out, but the server still lists them -- other devices upload them --
   * so the server's download/deletion lists and live push notifications must be filtered too.
   * Otherwise a device with plugin sync off keeps pulling plugin files over its own installed ones
   * (a conflict every sync) and could even have an installed plugin deleted by a remote tombstone.
   */
  /** Anything under <configDir>/plugins/ -- plugin code, manifest, styles and each plugin's data. */
  private isPluginFolderFile(filePath: string): boolean {
    return filePath.replace(/\\/g, "/").startsWith(`${this.vault.configDir}/plugins/`);
  }

  private isDisabledByOption(filePath: string): boolean {
    const p = filePath.replace(/\\/g, "/");
    const configDir = this.vault.configDir;
    if (p === `${configDir}/bookmarks.json`) return !this.settings.syncBookmarks;
    const isPluginFile = p.startsWith(`${configDir}/plugins/`);
    if (p === `${configDir}/community-plugins.json`) return !this.settings.syncPlugins;
    if (!isPluginFile) return false;
    if (!this.settings.syncPlugins) return true;
    return !this.settings.syncPluginData && p.endsWith("/data.json");
  }

  private isIgnored(filePath: string): boolean {
    return isIgnoredPath(filePath, this.settings, this.vault.configDir);
  }

  public async sync(): Promise<SyncResult> {
    this.rejectedDeletions = new Set();
    this.downloadFailureReasons = new Map();
    this.downloadFailuresLogged = new Set();
    this.unstorablePaths = new Set();
    this.adoptedServerPaths = new Set();
    let retries = 3;
    let delay = 1000;

    while (true) {
      try {
        return await this.internalSync();
      } catch (e: unknown) {
        retries--;
        if (retries <= 0) {
          throw e;
        }
        console.warn(`Sync failed, retrying in ${delay}ms... (Remaining retries: ${retries})`, e);
        this.onRetry?.({ delayMs: delay, retriesLeft: retries });
        await new Promise((resolve) => window.setTimeout(resolve, delay));
        delay *= 2;
      }
    }
  }

  // Builds one file's full [header, data..., eof] FileChunk sequence -- shared by both upload
  // paths below (streaming and the batched gRPC-Web fallback), which only differ in how these
  // chunks get onto the wire, not in how they're built.
  // Reuses the buffer read (and, under E2EE, encrypted) during the scan step above when
  // available -- this is what avoids reading/re-encrypting every file a second time here, which
  // is otherwise unavoidable on the very first sync since need_upload == every file.
  private async prepareUploadFile(
    uploadPath: string,
    scannedWireBuffers: Map<string, { buffer: ArrayBuffer; hash: string; mtime: number }>
  ): Promise<{ path: string; data: ArrayBuffer; contentHash: string; mtimeMs: number; baseHash?: string } | null> {
    try {
      const cached = scannedWireBuffers.get(uploadPath);
      let sendBuffer: ArrayBuffer;
      let contentHash: string;
      let mtime: number;

      if (cached) {
        sendBuffer = cached.buffer;
        contentHash = cached.hash;
        mtime = cached.mtime;
        // Consumed -- release it now instead of holding it until the whole sync finishes, so
        // later files/batches don't keep every earlier one's buffers alive at once.
        scannedWireBuffers.delete(uploadPath);
      } else {
        const exists = await existsByPath(this.vault, uploadPath);
        if (!exists) return null;

        const arrayBuffer = await readBinaryByPath(this.vault, uploadPath);
        sendBuffer = arrayBuffer;
        contentHash = "";

        if (this.settings.enableE2EE && this.settings.e2eePassword && !this.isServerMerged(uploadPath)) {
          const key = await this.getE2eeKey();
          sendBuffer = await this.encryptData(arrayBuffer, key);
          contentHash = await sha256(sendBuffer);
        } else {
          contentHash = await sha256(arrayBuffer);
        }

        const stat = await statByPath(this.vault, uploadPath);
        mtime = stat ? stat.mtime : Date.now();
      }

      const upload: { path: string; data: ArrayBuffer; contentHash: string; mtimeMs: number; baseHash?: string } = {
        path: uploadPath, data: sendBuffer, contentHash, mtimeMs: mtime,
      };
      // Tells the server which version this device built on, so it merges instead of overwriting.
      if (this.isServerMerged(uploadPath)) upload.baseHash = (await this.lastSyncedHashStore?.get(uploadPath)) || "0";
      return upload;
    } catch (err) {
      console.error(`Error preparing ${uploadPath} for upload:`, err);
      return null;
    }
  }

  // Uploads exactly `paths` (a subset of needUploadList on the first call, a shrinking list of
  // previously-failed paths on retries -- see internalSync's retry loop) via the transport.
  // Failures are reported through `onAck` like any other ack, not thrown -- a single bad file
  // must not abort the rest of the batch.
  private async uploadFileBatch(
    paths: string[],
    vaultId: string,
    scannedWireBuffers: Map<string, { buffer: ArrayBuffer; hash: string; mtime: number }>,
    sizeByPath: Map<string, number>,
    onAck: (ack: { path: string; ok: boolean; error: string }) => void
  ): Promise<void> {
    if (paths.length === 0) return;

    // Split into multiple batches bounded by byte size and file count -- keeps only one batch's
    // worth of prepared (already-encrypted, for E2EE) file bytes in memory at a time instead of
    // the whole need-upload set at once, same reasoning as runBatchedDownloads' batching.
    // MAX_FILES_PER_BATCH exists because byte size alone isn't enough of a cap: a real vault is
    // dominated by many small notes, so a byte-only cap lets one batch swallow nearly the whole
    // list before it fills up.
    const BATCH_TARGET_BYTES = 20 * 1024 * 1024;
    const MAX_FILES_PER_BATCH = 500;
    const uploadBatches = groupIntoBatches(paths, (p) => sizeByPath.get(p) ?? 0, BATCH_TARGET_BYTES, MAX_FILES_PER_BATCH);

    for (const batchPaths of uploadBatches) {
      // Reading/hashing (and, under E2EE, encrypting) each file one at a time is an O(files)
      // chain of Capacitor-bridge round trips -- this overlaps them instead. mapWithConcurrency
      // preserves per-item result order, though the transport doesn't depend on that ordering
      // (each prepared file carries its own path).
      const UPLOAD_PREP_CONCURRENCY = 8;
      const prepared = await mapWithConcurrency(batchPaths, UPLOAD_PREP_CONCURRENCY, (uploadPath) =>
        this.prepareUploadFile(uploadPath, scannedWireBuffers)
      );
      // One that couldn't be prepared (gone, unreadable) isn't sent: the server's version there was
      // neither replaced nor seen, so the cursor stays put.
      batchPaths.forEach((p, i) => {
        if (prepared[i] === null) this.cursorBlockers.add(p);
      });
      const files = prepared.filter((f): f is NonNullable<typeof f> => f !== null);
      for (const f of files) this.uploadedHashByPath.set(f.path, f.contentHash);

      // Handle this batch's acks before preparing the next -- deliberately sequential (no
      // pipelining of batch N+1's prep against batch N's send/ack wait), same tradeoff as before.
      await this.transport.uploadBatch(vaultId, files, onAck);
    }
  }

  private conflictBackupPath(path: string): string {
    const ext = pathUtil.extname(path);
    const baseName = path.substring(0, path.length - ext.length);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    return `${baseName}.sync-conflict-${timestamp}${ext}`;
  }

  // Backs up `path`'s current local content to `<name>.sync-conflict-<timestamp>.<ext>` before
  // it's about to be replaced -- shared by every conflictResolution path that needs this safety
  // net (manual, server-wins, merge's can't-attempt-at-all fallback, and merge's marked-conflict
  // case).
  private async backupLocalVersion(path: string, target: string = path): Promise<string> {
    const oldData = await readBinaryByPath(this.vault, path);
    const conflictPath = this.conflictBackupPath(target);
    await writeBinaryByPath(this.vault, conflictPath, oldData);
    return conflictPath;
  }

  // Re-checked before every write a download makes (each await in between gives the user a chance
  // to delete the file): a tombstone newer than this Delta goes through skipDeletedMidSync.
  // null = go ahead and write.
  private async checkRemovedMidSync(path: string, plainData: ArrayBuffer, serverHash: string): Promise<boolean | null> {
    if (this.deletedMidSync(path)) return this.skipDeletedMidSync(path, plainData, serverHash);
    return null;
  }

  // Deleted/renamed locally while a download of it was in flight (its tombstone isn't the one this
  // Delta sent).
  private deletedMidSync(path: string): boolean {
    const tombstone = this.deletedFiles[path];
    return tombstone !== undefined && tombstone !== this.sentTombstones.get(path);
  }

  // A download that was held back (the local file is kept as it is) and counts as failed. A full sync
  // retries it and shows it. A pushed change has no such follow-up -- its result is not looked at --
  // so it is marked as skipped: main.ts then schedules a full sync soon.
  private heldBack(path: string): false {
    if (!this.inFullSync) this.skippedDownloadPaths.add(path);
    return false;
  }

  // The local file is kept and its conflict copy could not be written: not a failure to retry at once
  // (the same error would come), but not silent either. The cursor stays put; the path is marked as
  // skipped, so it is not counted as downloaded and a pushed change gets a full sync soon (main.ts).
  private keptWithoutCopy(path: string): true {
    this.cursorBlockers.add(path);
    this.skippedDownloadPaths.add(path);
    return true;
  }

  // Doesn't write the download back, keeps the tombstone and records no merge base -- the next
  // Delta settles it. But that tombstone will delete the server's (newer) version, so its content
  // is kept as a conflict copy rather than lost. Accepted, not a failure: retrying would only hit
  // this same skip.
  //
  // A pushed download (no Delta behind it) over a still-pending local tombstone isn't written or
  // backed up either, and its hash isn't recorded as seen: the next Delta sends the tombstone with
  // the base this device had, so the server refuses it (this device never had that edit) and the
  // edit comes back -- reported as a refused delete.
  private async skipDeletedMidSync(path: string, plainData: ArrayBuffer, serverHash: string): Promise<boolean> {
    // A retried batch comes back here for the same file: its copy is already written.
    const alreadyKept = this.skippedDownloadPaths.has(path) && !this.cursorBlockers.has(path);
    this.skippedDownloadPaths.add(path);
    if (alreadyKept && this.inFullSync) return true;
    this.onLog?.("debug", `Skipped downloading ${path}: deleted/renamed locally mid-sync`);
    if (!this.inFullSync) return true;
    try {
      // Never recreate a folder the user just deleted or renamed away: put the copy at the vault
      // root instead.
      const slash = path.lastIndexOf("/");
      const dir = slash >= 0 ? path.slice(0, slash) : "";
      const parentGone = dir !== "" && !(await existsByPath(this.vault, dir));
      const target = parentGone ? path.slice(slash + 1) : path;
      if (!parentGone) await this.ensureFolderForPath(path);
      const conflictPath = await this.backupRemoteVersion(target, plainData);
      // That version was seen (kept as a copy): the tombstone's base_hash, so the server deletes it.
      this.lastSyncedHashStore?.setServerHash(path, serverHash);
      new Notice(t("plugins.sync.msg-conflict-backup-created", "Conflict backup created: {{filename}}", { filename: pathUtil.basename(conflictPath) }));
    } catch (backupErr) {
      // Nowhere kept: that version isn't counted as seen (no server hash recorded, and the cursor
      // stays put), so the server won't let the tombstone delete it. Not a failure -- a retry
      // would only hit the same skip.
      console.error(`Failed to back up the remote version of ${path}:`, backupErr);
      this.cursorBlockers.add(path);
    }
    return true;
  }

  // client-wins keeps the local file exactly as-is (never overwritten), but the losing remote
  // edit -- a real change made on another device -- must not just vanish either: it's written
  // alongside as a conflict copy instead of being silently discarded, the same safety net every
  // other resolution mode gets for whichever side loses. (Also used for a mid-sync-deleted file's
  // server version, see skipDeletedMidSync.)
  private async backupRemoteVersion(path: string, data: ArrayBuffer): Promise<string> {
    const conflictPath = this.conflictBackupPath(path);
    await writeBinaryByPath(this.vault, conflictPath, data);
    return conflictPath;
  }

  // Attempts a 3-way merge for a conflicting text file: diffs the last-synced "base" version
  // against both the current local and current remote content (node-diff3's `merge`, the same
  // diff3 algorithm git itself uses for merges). Non-overlapping edits from both sides are always
  // combined automatically; where both sides changed the *same* lines, that one region gets
  // git-style `<<<<<<<`/`=======`/`>>>>>>>` conflict markers inline instead of losing either
  // side's edits wholesale -- everything else in the file still merges normally around it.
  // Returns null (meaning: fall back to the old backup-and-overwrite-with-remote behavior)
  // only when a merge can't be attempted at all -- not a text file, no recorded last-synced hash
  // for this path, or that base version has since been pruned from server history.
  private async tryAutoMergeConflict(
    path: string,
    remotePlainData: ArrayBuffer
  ): Promise<{ mergedText: string; hasConflictMarkers: boolean } | null> {
    if (!isTextFilePath(path) || !this.lastSyncedHashStore) return null;

    try {
      const baseHash = await this.lastSyncedHashStore.get(path);
      if (!baseHash) return null;

      // The base must be a version in this vault's own server history: a hash that came from
      // somewhere else (another vault's entry in the pre-0.0.39 shared store) isn't found, and
      // nothing is merged against it.
      const history = await this.getFileHistory(path);
      const baseEntry = history.find((h) => h.content_hash === baseHash && !h.deleted);
      if (!baseEntry) return null;

      const baseData = await this.downloadHistoryVersion(path, baseEntry.history_id);
      const localData = await readBinaryByPath(this.vault, path);

      const decoder = new TextDecoder("utf-8");
      const baseText = decoder.decode(baseData);
      const localText = decoder.decode(localData);
      const remoteText = decoder.decode(remotePlainData);

      if (isMergeableConfigJson(path)) {
        const semantic = mergeConfigJson(baseText, localText, remoteText);
        if (semantic !== null) return { mergedText: semantic, hasConflictMarkers: false };
      }

      const { conflict, result } = mergeDiff3(localText, baseText, remoteText, {
        stringSeparator: "\n",
        label: { a: "local", b: "remote" },
      });
      return { mergedText: result.join("\n"), hasConflictMarkers: conflict };
    } catch (e: unknown) {
      console.error(`Merge attempt failed for ${path}, falling back to conflict backup:`, e);
      return null;
    }
  }

  // Downloads exactly `paths`, same shrinking-list-on-retry usage as uploadFileBatch above.
  // Per-file failures (hash mismatch, save error) are collected into `failedPaths` and returned
  // rather than thrown, so one bad file doesn't lose the rest of the batch.
  // progressState is shared across every batch of a single sync's downloads (see runDownloads)
  // so the reported "done/total" reflects the whole need-download set, not just this one batch.
  private async downloadFileBatch(
    paths: string[],
    vaultId: string,
    progressState: { done: number; total: number }
  ): Promise<{ downloadedCount: number; failedPaths: string[] }> {
    if (paths.length === 0) return { downloadedCount: 0, failedPaths: [] };

    // onFile returns whether the file was accepted -- the transport tallies
    // downloadedCount/failedPaths from that and from any exception it throws (see
    // WsSyncTransportAdapter.downloadBatch), so this no longer needs its own outer try/catch.
    return this.transport.downloadBatch(vaultId, paths, (file) => this.logDownloadFailure(file.path, async () => {
      this.reportProgress("download", ++progressState.done, progressState.total);

      const calculatedHash = await sha256(file.data);
      if (calculatedHash !== file.contentHash) {
        console.error(`Hash verification failed for downloaded file: ${file.path}`);
        this.reportDownloadFailure(
          file.path,
          `received content hash ${calculatedHash.slice(0, 12)} does not match the server's ${file.contentHash.slice(0, 12)}`
        );
        return false;
      }

      const currentPath = file.path;
      const currentMtime = file.mtimeMs;

      let plainData: ArrayBuffer = file.data;
      // calculatedHash is the hash of the wire bytes (ciphertext when E2EE is on) — reused
      // as-is for the cache when E2EE is off, since it's then already the plaintext hash
      // Publish needs; recomputed from the decrypted bytes otherwise (cheap: no extra I/O,
      // the buffer's already in memory). Computed up front (moved ahead of the conflict
      // check below) since the unconditional text merge attempt needs this plaintext as the
      // "remote" side of a 3-way merge, and client-wins needs it too, to back up the losing side.
      let plainHashForCache = calculatedHash;
      if (this.e2eeEnabled()) {
        plainData = await this.decryptUnlessPlainConfig(currentPath, file.data);
        plainHashForCache = await sha256(plainData);
      }

      // Both skip checks come before anything touches the vault (ensureFolderForPath would
      // otherwise recreate a parent folder the user just deleted or renamed).
      const removedBeforeWrite = await this.checkRemovedMidSync(currentPath, plainData, calculatedHash);
      if (removedBeforeWrite !== null) return removedBeforeWrite;

      await this.ensureFolderForPath(currentPath);

      const exists = await existsByPath(this.vault, currentPath);

      let handledByMerge = false;

      // Server-merged files: never merged here. If this device has edits the server hasn't seen,
      // keep them -- the next upload carries them (with baseHash) and the server merges; the merged
      // result comes back through an ordinary download. Otherwise just adopt the server's version.
      const serverMerged = this.isServerMerged(currentPath);
      if (exists && serverMerged && (await this.hasUnsyncedLocalEdit(currentPath))) {
        return true;
      }

      // Plugin folders are never merged line by line (that corrupts main.js with conflict markers
      // and pops a "merge conflict" notice on every sync): Delta already decided the server's copy
      // is the one to keep, so it is adopted as-is, like the server-merged config files above.
      const serverAuthoritative = this.isPluginFolderFile(currentPath);

      // A local copy that is byte-identical to the download, or that was not touched since the last
      // sync, is not a conflict (docs/specs/download-identical-no-conflict.md). Without this check a
      // file the merge never handles (images, PDFs, ...) got a ".sync-conflict" copy of itself.
      let localUntouched = false;
      if (exists && !serverMerged && !serverAuthoritative) {
        const before = await this.diskStat(currentPath);
        let verdict: "identical" | "untouched" | "changed" = "changed";
        try {
          verdict = await this.classifyLocalCopy(currentPath, before, plainData.byteLength, plainHashForCache);
          // The user may have saved while that ran: then the verdict describes a version that is gone,
          // and neither adopting nor skipping may act on it -- it is treated as a real conflict.
          if (verdict !== "changed" && !(await this.localStatUnchanged(currentPath, before))) verdict = "changed";
        } catch (e: unknown) {
          // Not told apart from a file that has local edits: overwriting it could lose them, and
          // backing it up fails for the same reason. It is left as it is. The reason goes to the diagnostics
          // log: mobile has no console.
          console.error(`Could not compare the local copy of ${currentPath} with the download:`, e);
          // Deleted meanwhile (that is why the read failed): the server's newer version is kept as a
          // copy, which is not a failure.
          const removedWhileComparing = await this.checkRemovedMidSync(currentPath, plainData, calculatedHash);
          if (removedWhileComparing !== null) return removedWhileComparing;
          this.reportDownloadFailure(currentPath, `the local copy could not be compared with the download (${errorMessage(e)}); left as it is`);
          // A failed download: shown in the sync result and retried, like any other. (Returning true
          // would hide it and, with the cursor held, stall the vault without a word.)
          return this.heldBack(currentPath);
        }
        if (verdict === "identical") {
          const removedAfterCheck = await this.checkRemovedMidSync(currentPath, plainData, calculatedHash);
          if (removedAfterCheck !== null) return removedAfterCheck;
          // Same bytes, but an older mtime than the server's: the server decides a differing hash by
          // mtime, so left alone the file would come down again on every sync. The identical bytes are
          // written with the server's mtime, after which the next Delta settles it by an upload.
          const rewritten = !!before && before.mtime < currentMtime;
          if (rewritten) {
            await this.writeSelfPath(currentPath, () => writeBinaryByPath(this.vault, currentPath, plainData, currentMtime));
            this.adoptedServerPaths.add(currentPath);
          }
          const indexed = this.vault.getAbstractFileByPath(currentPath);
          // The hash cache is keyed by the index's stat: a hash is put there only while the index
          // agrees with the disk (else it would be stored under the stat of different content).
          const indexIsCurrent = rewritten || !before || !(indexed instanceof TFile) || (Math.abs(indexed.stat.mtime - before.mtime) < 1 && indexed.stat.size === before.size);
          await this.recordServerVersionInSync(currentPath, plainHashForCache, calculatedHash, file.data.byteLength, currentMtime, calculatedHash, indexIsCurrent);
          this.clearSentTombstone(currentPath);
          if (!rewritten) this.unchangedDownloadPaths.add(currentPath);
          return true;
        }
        localUntouched = verdict === "untouched";
      }

      if (exists && !serverMerged && !serverAuthoritative && !localUntouched) {
        // Text files always attempt a 3-way merge first, regardless of settings.conflictResolution
        // -- tryAutoMergeConflict() itself gates on isTextFilePath() (see its own comment), so
        // this call is unconditional here (see 16_conflict_resolution_텍스트_상시병합.md). It
        // still returns null when it genuinely can't attempt one (not text, no
        // lastSyncedHashStore, no recorded base hash, or the base version was pruned from server
        // history) -- that's the only remaining case where conflictResolution's
        // server-wins/client-wins fallback applies to a text file; it always applies to a
        // non-text file, since merge is never attempted for those at all.
        const mergeAttempt = await this.tryAutoMergeConflict(currentPath, plainData);
        // That fetched history over the network -- the user may have deleted the file meanwhile.
        const removedDuringMerge = await this.checkRemovedMidSync(currentPath, plainData, calculatedHash);
        if (removedDuringMerge !== null) return removedDuringMerge;

        if (mergeAttempt !== null && !mergeAttempt.hasConflictMarkers) {
          // Clean merge -- local's and remote's edits didn't touch the same lines. If the
          // result is actually identical to what the server just sent (the common case for
          // a config-dir file like community-plugins.json when this device made no local
          // edits since its last sync), there is no real merge to speak of -- treat it as an
          // ordinary "adopt remote" download instead of a synthetic local edit. Doing the
          // latter unconditionally used to rely on this write being picked up by the
          // debounced auto-sync machinery and re-uploaded so lastSyncedHashStore would catch
          // up; whenever that indirect re-upload didn't happen promptly, the next sync's
          // Delta would still see this path as unresolved and re-offer it for merge, so the
          // exact same "Auto-merged" notice kept firing every sync even though nothing had
          // actually changed on either side.
          const remoteText = new TextDecoder("utf-8").decode(plainData);
          if (mergeAttempt.mergedText !== remoteText) {
            const mergedData = new TextEncoder().encode(mergeAttempt.mergedText).buffer;
            // Deliberately NOT writeSelfPath: this write should look like a fresh local edit
            // so the existing debounced-sync machinery (main.ts) picks it up and re-uploads
            // the merged result through the ordinary upload path on the next pass -- no
            // special immediate-reupload plumbing needed, since this write's mtime will be
            // newer than the server's stored version and Delta will naturally resolve it to
            // need_upload next time.
            await writeBinaryByPath(this.vault, currentPath, mergedData);
            this.lastSyncedHashStore?.setServerHash(currentPath, calculatedHash);
            new Notice(t("plugins.sync.msg-auto-merged", "Auto-merged {{filename}} — both changes kept", { filename: pathUtil.basename(currentPath) }));
            const mergedFile = this.vault.getAbstractFileByPath(currentPath);
            if (this.hashCache && mergedFile instanceof TFile) {
              // Plain hash only (no wire hash): a merged version reaches the server only by being
              // uploaded, and that upload's ack records it as the merge base -- the base_hash a
              // later tombstone of this file carries, so its local_hash isn't needed.
              this.hashCache.set(mergedFile, await sha256(mergedData));
            }
            handledByMerge = true;
          }
          // else: falls through to the ordinary "adopt remote" write below -- no local content
          // is being discarded, so no backup and no synthetic-edit notice.
        } else if (mergeAttempt !== null) {
          // Some region really was edited on both sides -- everything else already merged
          // automatically; only that region is left, marked inline (git-style) for the user
          // to resolve by hand. Back up the pre-merge local content first, same safety net as
          // the fallback path below, then write the merged-with-markers file itself via
          // writeSelfPath so it doesn't immediately re-upload with unresolved markers still in
          // it -- the user's own next edit (removing the markers) is what should trigger the
          // next sync.
          let preMergeBackup: string | null = null;
          try {
            preMergeBackup = await this.backupLocalVersion(currentPath);
          } catch (backupErr) {
            console.error(`Failed to create pre-merge backup for ${currentPath}:`, backupErr);
          }
          const mergedData = new TextEncoder().encode(mergeAttempt.mergedText).buffer;
          // The backup above awaited the vault -- the user may have deleted the file meanwhile.
          // Then that local copy is of a version the user just deleted: dropped, so only the
          // remote version's copy (skipDeletedMidSync) is left.
          if (preMergeBackup !== null && this.deletedMidSync(currentPath)) {
            const backupPath = preMergeBackup;
            try {
              await this.writeSelfPath(backupPath, () => this.vault.adapter.remove(backupPath));
            } catch (e: unknown) {
              console.error(`Failed to drop the pre-merge backup ${backupPath}:`, e);
            }
          }
          const removedDuringBackup = await this.checkRemovedMidSync(currentPath, plainData, calculatedHash);
          if (removedDuringBackup !== null) return removedDuringBackup;
          await this.writeSelfPath(currentPath, () => writeBinaryByPath(this.vault, currentPath, mergedData));
          this.lastSyncedHashStore?.setServerHash(currentPath, calculatedHash);
          new Notice(t("plugins.sync.msg-merge-conflict-markers", "Merge conflict in {{filename}} — resolve the <<<<<<< markers and save", { filename: pathUtil.basename(currentPath) }));
          const mergedFile = this.vault.getAbstractFileByPath(currentPath);
          if (this.hashCache && mergedFile instanceof TFile) {
            // Plain hash only (no wire hash): a merged version reaches the server only by being
            // uploaded, and that upload's ack records it as the merge base -- the base_hash a
            // later tombstone of this file carries, so its local_hash isn't needed.
            this.hashCache.set(mergedFile, await sha256(mergedData));
          }
          handledByMerge = true;
        } else if (this.settings.conflictResolution === "client-wins") {
          // No merge was attempted (non-text, or a text file with nothing to merge against) --
          // the local file wins and is left untouched, but the losing remote edit is a real
          // change made on another device: back it up as a conflict copy instead of silently
          // discarding it, the same safety net server-wins gets below.
          try {
            const conflictPath = await this.backupRemoteVersion(currentPath, plainData);
            new Notice(t("plugins.sync.msg-conflict-backup-created", "Conflict backup created: {{filename}}", { filename: pathUtil.basename(conflictPath) }));
          } catch (backupErr) {
            // Not kept anywhere: the server's version isn't counted as seen (no server hash, the
            // cursor stays put) -- still not a failure, see keptWithoutCopy.
            console.error(`Failed to create conflict backup for ${currentPath}:`, backupErr);
            this.reportDownloadFailure(currentPath, `the server's version could not be saved as a conflict copy (${errorMessage(backupErr)}); the local file was kept`);
            return this.keptWithoutCopy(currentPath);
          }
          // The server's version was seen (and kept as a copy) -- a later delete here must know it.
          this.lastSyncedHashStore?.setServerHash(currentPath, calculatedHash);
          // Deliberately not a failure -- retrying would only hit this same skip forever.
          return true;
        } else {
          // "server-wins" (also the fallback for a text file merge couldn't be attempted for):
          // back up local, then fall through to the ordinary adopt-remote write below.
          try {
            const conflictPath = await this.backupLocalVersion(currentPath);
            new Notice(t("plugins.sync.msg-conflict-backup-created", "Conflict backup created: {{filename}}", { filename: pathUtil.basename(conflictPath) }));
          } catch (backupErr) {
            // The local edits are not kept anywhere: overwriting would lose them. The file stays as
            // it is, and the cursor stays put.
            console.error(`Failed to create conflict backup for ${currentPath}:`, backupErr);
            // The user may have deleted the file meanwhile (that is why reading it failed): then it is
            // the server's version that is kept as a copy.
            const removedDuringBackup = await this.checkRemovedMidSync(currentPath, plainData, calculatedHash);
            if (removedDuringBackup !== null) return removedDuringBackup;
            this.reportDownloadFailure(currentPath, `the local copy could not be saved as a conflict copy (${errorMessage(backupErr)}); left as it is`);
            return this.keptWithoutCopy(currentPath);
          }
        }
      }

      if (!handledByMerge) {
        const removedBeforeFinalWrite = await this.checkRemovedMidSync(currentPath, plainData, calculatedHash);
        if (removedBeforeFinalWrite !== null) return removedBeforeFinalWrite;
      }

      if (!handledByMerge) {
        // mtime is set here, atomically, via Obsidian's own write options -- works the same
        // way on desktop and mobile, and TFile.stat reflects it immediately afterward.
        await this.writeSelfPath(currentPath, () => writeBinaryByPath(this.vault, currentPath, plainData, currentMtime));
        this.adoptedServerPaths.add(currentPath);

        // Seeds the same cache Publish's diff scan reads from, so a file that just arrived via
        // regular sync doesn't get re-read and re-hashed the next time Publish checks it. Only
        // recorded as "confirmed in sync with server" when the server's own content was taken as-is
        // -- a merge produces content the server doesn't have yet, so that path must not be marked
        // synced until the merged result is actually uploaded. Keyed on calculatedHash (the
        // wire/ciphertext hash under E2EE, same as plain hash otherwise) to match the hash space
        // Delta/history use server-side -- NOT plainHashForCache, which is the plaintext hash.
        await this.recordServerVersionInSync(
          currentPath, plainHashForCache, calculatedHash, file.data.byteLength, currentMtime,
          serverMerged ? plainHashForCache : calculatedHash
        );
      }

      // Only the tombstone this Delta sent (the server's newer version won over it) -- one the user
      // set since is theirs to keep.
      this.clearSentTombstone(currentPath);

      return true;
    }));
  }

  // Records a version taken from the server as "in sync": the hash cache Publish reads (with the wire
  // hash too under E2EE, so a later delete of the file names exactly this version) and the
  // last-synced record (storeHash, in the hash space that record uses).
  private async recordServerVersionInSync(
    path: string,
    plainHash: string,
    wireHash: string,
    wireSize: number,
    mtimeMs: number,
    storeHash: string,
    updateHashCache = true
  ): Promise<void> {
    if (this.hashCache && updateHashCache) {
      const written = this.vault.getAbstractFileByPath(path);
      if (written instanceof TFile) {
        const fp = await this.currentKeyFingerprint();
        this.hashCache.set(written, plainHash, fp ? { hash: wireHash, size: wireSize, keyFingerprint: fp } : undefined);
      }
    }
    this.lastSyncedHashStore?.set(path, storeHash, mtimeMs);
  }

  // Only the tombstone this Delta sent (the server's newer version won over it) -- one the user set
  // since is theirs to keep.
  private clearSentTombstone(path: string): void {
    if (this.deletedFiles[path] !== undefined && this.deletedFiles[path] === this.sentTombstones.get(path)) {
      delete this.deletedFiles[path];
    }
  }

  // How the local copy of a file being downloaded relates to the download and to the last sync:
  //  - "identical": same plaintext as the download (size is compared first: a different size cannot
  //    be identical, so the file is not even hashed);
  //  - "untouched": different, but exactly the version recorded at the last sync (never edited here);
  //  - "changed": anything else, including no record of a last sync.
  private async classifyLocalCopy(
    path: string,
    stat: { mtime: number; size: number } | null,
    downloadSize: number,
    downloadPlainHash: string
  ): Promise<"identical" | "untouched" | "changed"> {
    const local = this.localHashes(path, stat);
    if (!stat || stat.size === downloadSize) {
      if ((await local.plain()) === downloadPlainHash) return "identical";
    }
    const lastSynced = await this.lastSyncedHashStore?.get(path);
    if (!lastSynced) return "changed";
    return (await local.sync()) === lastSynced ? "untouched" : "changed";
  }

  // The local file's hashes, each worked out only when asked for: `plain`, and `sync` -- the hash in the
  // space the last-synced record uses (the ciphertext hash under E2EE; encryption is deterministic, see
  // encryptData -- else the same as `plain`). Under E2EE the file is encrypted only when `sync` is
  // needed, not for the identical check.
  //
  // The hash cache is only read (ContentHashCache.peek), never written from here: a save while the file is
  // being hashed would otherwise store the old content's hash under the new stat. It is keyed by
  // Obsidian's index (TFile.stat), which lags behind the disk when another program rewrote the file, so
  // it is used only where the disk's own stat (`disk`) agrees with the index; otherwise the file is read.
  private localHashes(path: string, disk: { mtime: number; size: number } | null): { plain: () => Promise<string>; sync: () => Promise<string> } {
    const memo = <T>(fn: () => Promise<T>): (() => Promise<T>) => {
      let p: Promise<T> | undefined;
      return () => (p ??= fn());
    };
    const read = memo(() => readBinaryByPath(this.vault, path));
    const cached = memo(async () => {
      const file = this.vault.getAbstractFileByPath(path);
      if (!this.hashCache || !(file instanceof TFile)) return null;
      // mtime is compared with a millisecond of slack: the disk may report a fraction the index lacks
      if (disk && (Math.abs(file.stat.mtime - disk.mtime) >= 1 || file.stat.size !== disk.size)) return null;
      return this.hashCache.peek(file);
    });
    const plain = memo(async () => (await cached())?.hash ?? sha256(await read()));
    const sync = memo(async () => {
      if (!this.e2eeEnabled()) return plain();
      const entry = await cached();
      if (entry?.wireHash !== undefined && entry.keyFingerprint === (await this.currentKeyFingerprint())) return entry.wireHash;
      return (await this.getFileMetadataFromBuffer(await read(), path)).hash;
    });
    return { plain, sync };
  }

  // The file's stat as the disk reports it (the adapter), falling back to Obsidian's index where the
  // adapter has none. The index is refreshed by a file watcher and can lag behind another program.
  private async diskStat(path: string): Promise<{ mtime: number; size: number } | null> {
    try {
      const disk = await this.vault.adapter.stat(path);
      if (disk) return { mtime: disk.mtime, size: disk.size };
    } catch {
      /* no disk stat: the index's is used */
    }
    try {
      return await statByPath(this.vault, path);
    } catch {
      return null; // no stat at all: the size check is skipped and the file is compared by content
    }
  }

  private async localStatUnchanged(path: string, before: { mtime: number; size: number } | null): Promise<boolean> {
    if (!before) return true;
    const after = await this.diskStat(path);
    // Gone (or unreadable) now although it was there a moment ago: it changed.
    // 1 ms of slack: the disk may report a fraction where the index (the fallback) has whole ms
    return !!after && Math.abs(after.mtime - before.mtime) < 1 && after.size === before.size;
  }

  // Runs one downloaded file's handling and writes why it failed to the sync diagnostics log: on mobile
  // there's no console to read the console.error from (docs/specs/download-failure-reasons.md). The
  // error is rethrown for the transport, which counts the path as failed as before.
  private async logDownloadFailure(path: string, run: () => Promise<boolean>): Promise<boolean> {
    try {
      return await run();
    } catch (e: unknown) {
      this.reportDownloadFailure(path, errorMessage(e));
      throw e;
    }
  }

  // The reason is kept for the "still failing" summary; the line itself is written once per path and
  // reason per sync (a retry of the same failure doesn't repeat it).
  private reportDownloadFailure(path: string, reason: string): void {
    this.downloadFailureReasons.set(path, reason);
    const key = `${path}\u0000${reason}`;
    if (this.downloadFailuresLogged.has(key)) return;
    this.downloadFailuresLogged.add(key);
    this.onLog?.("warn", `Download of ${path} failed: ${reason}`);
  }

  // Extracted from internalSync's 3-2 step (see runDownloads's own comment for why deletions and
  // downloads are handled separately) so the same logic can also run for a single pushed
  // deletion (see applyPushedFileChange) without a full Delta round trip. Returns whether a
  // local delete actually happened (internalSync's deleteCount only increments on that, not on
  // a not-found no-op) -- the deletedFiles tombstone is cleared regardless, same as before this
  // was extracted.
  private async applyServerDeletion(metaPath: string): Promise<boolean> {
    let deleted = false;
    let deleteFailed = false;
    let folderDeleted = false;
    try {
      const file = this.vault.getAbstractFileByPath(metaPath);
      if (file instanceof TFolder && file.children.length > 0) {
        // Never trash a folder along with files still in it: each file is deleted, or not, by its
        // own tombstone. (pumice-server tracks files only, so this is just a safety net.)
        this.onLog?.("debug", `Not trashing non-empty folder ${metaPath} on a server deletion`);
      } else if (file) {
        // A file, or an empty folder (see above) -- no descendants whose delete events could be
        // mistaken for the user's. A file with edits this device never synced is backed up first:
        // the delete was made on a version without them, and they'd be lost otherwise.
        if (file instanceof TFile) await this.backUpUnsyncedEditsBeforeDelete(metaPath);
        folderDeleted = file instanceof TFolder;
        await this.writeSelfPath(metaPath, () => this.fileManager.trashFile(file));
        deleted = true;
      } else if (!metaPath.startsWith(`${this.vault.configDir}/`) && !hasDotSegment(metaPath) && (await this.vault.adapter.exists(metaPath))) {
        // On disk but not in the index: another spelling of a live note on a case-insensitive
        // disk (not this file -- skipped), or not indexed yet (not applied: the cursor stays put
        // and the merge base stays, so this deletion comes up again).
        // Compared the way such a disk does: case-insensitively, and across Unicode normal forms
        // (a macOS path can be indexed as NFD while the server has NFC).
        const fold = (p: string): string => p.normalize("NFC").toLowerCase();
        const key = fold(metaPath);
        const nfc = metaPath.normalize("NFC");
        // The same name in another Unicode normal form is this very note: deleted as such.
        const sameNote = this.vault.getFiles().find((f) => f.path !== metaPath && f.path.normalize("NFC") === nfc);
        const variant = !sameNote && this.vault.getFiles().some((f) => f.path !== metaPath && fold(f.path) === key);
        if (sameNote) {
          await this.backUpUnsyncedEditsBeforeDelete(sameNote.path);
          await this.writeSelfPath(sameNote.path, () => this.fileManager.trashFile(sameNote));
          // Its records are keyed by the local spelling: dropped too (a later, unrelated note
          // there must not inherit them).
          this.lastSyncedHashStore?.delete(sameNote.path);
          this.hashCache?.delete(sameNote.path);
          deleted = true;
        } else if (!variant && !this.vaultIndexReady) {
          // Not indexed yet (startup): not applied -- the cursor stays put, the merge base stays.
          this.cursorBlockers.add(metaPath);
          deleteFailed = true;
        } else if (!variant) {
          // Indexed vault, and still not in it: a file Obsidian doesn't index. To the trash.
          await this.writeSelfPath(metaPath, async () => {
            if (!(await this.vault.adapter.trashSystem(metaPath))) await this.vault.adapter.trashLocal(metaPath);
          });
          deleted = true;
        }
      } else if ((metaPath.startsWith(`${this.vault.configDir}/`) || hasDotSegment(metaPath)) && (await this.vault.adapter.exists(metaPath))) {
        // A file outside the vault index (.obsidian/*, or under any dot-folder, which Obsidian
        // never indexes) — deleting directly via the Adapter is the only option. Only there: a note path the index doesn't have can still "exist" on
        // a case-insensitive disk as another spelling of a live note. Unsynced edits are kept
        // first, as for a note.
        await this.backUpUnsyncedEditsBeforeDelete(metaPath);
        // To the trash, like a note (fileManager.trashFile): recoverable, and a file this device
        // knew nothing about needs no copy. The system trash, else the vault's own.
        // A plugin's own files are its state: removed outright (not into the user's trash).
        if (metaPath.startsWith(`${this.vault.configDir}/plugins/`)) {
          await this.writeSelfPath(metaPath, () => this.vault.adapter.remove(metaPath));
        } else {
          await this.writeSelfPath(metaPath, async () => {
            if (!(await this.vault.adapter.trashSystem(metaPath))) await this.vault.adapter.trashLocal(metaPath);
          });
        }
        deleted = true;
      }
    } catch (e: unknown) {
      deleteFailed = true;
      // Still here: this device hasn't applied that version (the deletion), so no cursor past it.
      this.cursorBlockers.add(metaPath);
      console.error(`Failed to delete local file ${metaPath}:`, e);
    }
    if (this.deletedFiles[metaPath]) {
      delete this.deletedFiles[metaPath];
    }
    // The server deleted this path, so drop its merge base whether or not a local copy was found
    // -- otherwise a later, unrelated note at the same path would inherit it. Kept if the local
    // delete failed: the file is still here.
    if (!deleteFailed) {
      this.lastSyncedHashStore?.delete(metaPath);
      this.hashCache?.delete(metaPath);
      // A folder: its descendants' delete events are self-writes (ignored by main.ts), so their
      // merge bases are dropped here.
      if (folderDeleted) {
        this.lastSyncedHashStore?.deletePrefix(`${metaPath}/`);
        this.hashCache?.deletePrefix(`${metaPath}/`);
      }
    }
    return deleted;
  }

  private async backUpUnsyncedEditsBeforeDelete(path: string): Promise<void> {
    try {
      const local = await readBinaryByPath(this.vault, path);
      // With its path: a server-merged file is never encrypted, so its hash is the plain one.
      const { hash } = await this.getFileMetadataFromBuffer(local, path);
      // Only hashes written under the current encryption key compare with this one: one from
      // before E2EE was turned on, or under another password, says nothing either way.
      const fp = await this.currentKeyFingerprint();
      const entry = await this.lastSyncedHashStore?.getEntry(path);
      const sameKey = (f: string | undefined): boolean => f === undefined || f === fp;
      let base = entry?.hash && sameKey(entry.fp) ? entry.hash : null;
      const seen = entry?.serverHash && sameKey(entry.serverFp) ? entry.serverHash : null;
      // A version this device synced or saw on the server: nothing to lose.
      if (hash === base || hash === seen) return;
      // Trusted only as a version of this vault (its server history): one imported from the
      // pre-0.0.39 shared store can be another vault's. If the history can't be read, kept.
      if (base) {
        try {
          const history = await this.getFileHistory(path);
          if (Array.isArray(history) && !history.some((h) => h.content_hash === base)) base = null;
        } catch {
          /* kept */
        }
      }
      // Nothing known about it under this key (never synced here, its record lost, or made under
      // another key): no copy -- the trash keeps the file, and a copy would sync out to every
      // device. Unless the vault deletes permanently ("Deleted files" setting): then it's a note
      // trashFile wouldn't keep -- copied. (Adapter-only files go to the trash regardless.)
      if (!base && !seen) {
        const trashOption = (this.vault as unknown as { getConfig?: (k: string) => unknown }).getConfig?.("trashOption");
        const viaFileManager = this.vault.getAbstractFileByPath(path) instanceof TFile;
        if (!(viaFileManager && trashOption === "none")) return;
        // Permanent delete: still no copy if the local file is a version the server already has
        // at this path (it was in sync -- e.g. synced before merge bases were recorded). The
        // history holds the wire hash, as `hash` is. If the history can't be read, copied.
        try {
          const history = await this.getFileHistory(path);
          if (Array.isArray(history) && history.some((h) => !h.deleted && h.content_hash === hash)) return;
        } catch {
          /* copied */
        }
      }
      // A config-dir file's copy goes to the vault root: in the config dir it would keep a removed
      // plugin's folder alive and sync into every device's config. A plugin's own files are its
      // state, not the user's writing: no copy.
      const configPrefix = `${this.vault.configDir}/`;
      if (path.startsWith(`${configPrefix}plugins/`)) return;
      const target = path.startsWith(configPrefix) ? path.slice(configPrefix.length).replace(/\//g, " - ") : path;
      const conflictPath = await this.backupLocalVersion(path, target);
      new Notice(t("plugins.sync.msg-conflict-backup-created", "Conflict backup created: {{filename}}", { filename: pathUtil.basename(conflictPath) }));
    } catch (e: unknown) {
      console.error(`Failed to back up local edits of ${path} before a server deletion:`, e);
    }
  }

  // 2026-08 push-metadata fidelity follow-up (see #11_websocket_동기화_프로토콜_설계.md and
  // llm-wiki/03-*.md) -- applies exactly the one file a `push` notification named, instead of
  // running a full internalSync()/Delta for every remote change regardless of how much actually
  // changed. Safe to call concurrently with nothing else touching this SyncClient instance (the
  // caller, main.ts, is responsible for not overlapping this with a full sync() call on shared
  // mutable state like deletedFiles/hashCache -- see main.ts's isSyncing guard).
  public async applyPushedFileChange(file: RemoteFileMetaWire): Promise<void> {
    this.inFullSync = false;
    this.skippedDownloadPaths = new Set();
    this.sentTombstones = new Map();
    // An ignored path is never synced, pushed or not (a full sync skips it the same way); nor is one
    // whose sync option is off.
    if (this.isIgnored(file.path) || this.isDisabledByOption(file.path)) return;
    if (this.lastSyncedHashStore) this.lastSyncedHashStore.keyFingerprint = await this.currentKeyFingerprint();
    if (file.is_deleted) {
      await this.applyServerDeletion(file.path);
      return;
    }
    await this.downloadFileBatch([file.path], this.vault.getName(), { done: 0, total: 1 });
  }

  private async internalSync(): Promise<SyncResult> {
    const vaultId = this.vault.getName();
    // The tombstones as the scan starts: one added or re-stamped after this was made while the
    // scan ran (see the snapshot) -- told apart by value, not by the clock (which can step back).
    const tombstonesAtScanStart = new Map(Object.entries(this.deletedFiles));
    const keyFingerprint0 = await this.currentKeyFingerprint();
    if (this.lastSyncedHashStore) this.lastSyncedHashStore.keyFingerprint = keyFingerprint0;
    // This attempt's own: nothing an earlier (failed) attempt left may leak into main.ts.
    this.failedDownloadPaths = new Set();
    this.cursorBlockers = new Set();

    // 1. Scan local file metadata. Reading and hashing every file one at a time (as this used to
    // do unconditionally) is what made regular sync so much slower than it needed to be on any
    // vault of real size, especially on mobile where each vault read crosses the Capacitor
    // bridge: SCAN_CONCURRENCY overlaps those reads, and ContentHashCache skips the read+hash
    // entirely for any file whose mtime/size haven't changed since it was last scanned -- the
    // common case for the vast majority of files on every sync after the first. This applies to
    // E2EE too: AES-GCM's IV here is deterministically derived from the plaintext hash (see
    // encryptData above), not random, so re-encrypting unchanged content always reproduces the
    // same ciphertext -- the wire hash is cached the same way, additionally keyed to the current
    // password (getKeyFingerprint) so a password change can't reuse a stale ciphertext hash.
    const SCAN_CONCURRENCY = 8;
    const filesToScan = this.vault.getFiles().filter((f) => !this.isIgnored(f.path));
    const hashCacheEntries: Array<{ file: TFile; hash: string }> = [];
    const keyFingerprint =
      this.settings.enableE2EE && this.settings.e2eePassword ? await this.getKeyFingerprint() : "";

    // Prefetches every path's cache entry in one IndexedDB transaction instead of letting each of
    // the getWireHash()/getHash() calls below open its own -- see #8_ContentHashCache_배치읽기_구현_계획.md.
    // Opening filesToScan.length separate transactions just to check for a cache hit is what made
    // the "scan X/Y" progress phase slow on vaults with many files, even when almost everything was
    // an unchanged-file cache hit.
    const prefetchedHashes = this.hashCache
      ? await this.hashCache.getMany(filesToScan.map((f) => f.path))
      : undefined;

    // Reused by the upload-prep step below so a file read (and, under E2EE, encrypted) during this
    // scan isn't read/encrypted a second time if it turns out to need uploading -- the common case
    // on the very first sync, when every file is new and nothing in ContentHashCache can help yet.
    // Bounded by a byte budget so a large vault's full first-sync upload set can't all be held in
    // memory at once; entries that don't fit are simply skipped and re-read at upload time as before.
    const REUSE_BUDGET_BYTES = 200 * 1024 * 1024;
    let reuseBudgetRemaining = REUSE_BUDGET_BYTES;
    const scannedWireBuffers = new Map<string, { buffer: ArrayBuffer; hash: string; mtime: number }>();
    const maybeCacheWireBuffer = (path: string, buffer: ArrayBuffer, hash: string, mtime: number): void => {
      if (buffer.byteLength > reuseBudgetRemaining) return;
      scannedWireBuffers.set(path, { buffer, hash, mtime });
      reuseBudgetRemaining -= buffer.byteLength;
    };

    let scanDone = 0;
    const scanResults = await mapWithConcurrency(filesToScan, SCAN_CONCURRENCY, async (file) => {
      let size: number;
      let hash: string;
      let plainHashForCache: string;
      let cacheable = true;

      if (this.settings.enableE2EE && this.settings.e2eePassword) {
        if (this.hashCache) {
          const meta = await this.hashCache.getWireHash(file, keyFingerprint, async () => {
            const arrayBuffer = await this.vault.readBinary(file);
            const encMeta = await this.getFileMetadataFromBuffer(arrayBuffer);
            maybeCacheWireBuffer(file.path, encMeta.buffer, encMeta.hash, file.stat.mtime);
            return { plainHash: await sha256(arrayBuffer), wireHash: encMeta.hash, wireSize: encMeta.size };
          }, prefetchedHashes);
          hash = meta.wireHash;
          size = meta.wireSize;
          plainHashForCache = meta.plainHash;
          // getWireHash already persisted the full record (plain hash + wire hash + fingerprint)
          // itself -- pushing it into the setMany batch below would overwrite that record with one
          // that's missing the wire fields, since IndexedDB put() replaces the whole value.
          cacheable = false;
        } else {
          const arrayBuffer = await this.vault.readBinary(file);
          const meta = await this.getFileMetadataFromBuffer(arrayBuffer);
          size = meta.size;
          hash = meta.hash;
          plainHashForCache = await sha256(arrayBuffer);
          maybeCacheWireBuffer(file.path, meta.buffer, meta.hash, file.stat.mtime);
        }
      } else if (this.hashCache) {
        hash = await this.hashCache.getHash(file, async () => {
          const arrayBuffer = await this.vault.readBinary(file);
          const computedHash = await sha256(arrayBuffer);
          maybeCacheWireBuffer(file.path, arrayBuffer, computedHash, file.stat.mtime);
          return computedHash;
        }, prefetchedHashes);
        size = file.stat.size;
        plainHashForCache = hash;
      } else {
        const arrayBuffer = await this.vault.readBinary(file);
        hash = await sha256(arrayBuffer);
        size = arrayBuffer.byteLength;
        plainHashForCache = hash;
        maybeCacheWireBuffer(file.path, arrayBuffer, hash, file.stat.mtime);
      }

      this.reportProgress("scan", ++scanDone, filesToScan.length);
      return { file, hash, size, plainHashForCache, cacheable };
    });

    interface LocalFileMeta {
      path: string;
      modified_at_ms: number;
      size_bytes: number;
      content_hash: string;
      is_deleted: boolean;
      base_hash?: string;
    }
    const localFilesMeta: LocalFileMeta[] = scanResults.map((r) => ({
      path: r.file.path,
      modified_at_ms: r.file.stat.mtime,
      size_bytes: r.size,
      content_hash: r.hash,
      is_deleted: false,
    }));

    // Seeds the same cache Publish's diff scan reads from, and re-seeds it here too so an
    // unchanged file's next scan (regular sync or Publish) stays a cache hit. Collected and
    // written in one batch rather than per file — a separate IndexedDB transaction per file
    // noticeably slows this down once there are hundreds/thousands of files.
    if (this.hashCache) {
      for (const r of scanResults) {
        if (r.cacheable) hashCacheEntries.push({ file: r.file, hash: r.plainHashForCache });
      }
      this.hashCache.setMany(hashCacheEntries);
    }

    // Explicitly include the bookmarks file in sync — {configDir}/bookmarks.json is a config file
    // outside the vault index, so it's never picked up as a TFile. The Vault API has no way to
    // reach it at all, so using the Adapter here is unavoidable.
    if (this.settings.syncBookmarks) {
      const bookmarkPath = `${this.vault.configDir}/bookmarks.json`;
      const exists = await this.vault.adapter.exists(bookmarkPath);
      if (exists) {
        try {
          const stat = await this.vault.adapter.stat(bookmarkPath);
          if (stat) {
            const arrayBuffer = await this.vault.adapter.readBinary(bookmarkPath);
            const { size, hash, buffer } = await this.getFileMetadataFromBuffer(arrayBuffer, bookmarkPath);
            maybeCacheWireBuffer(bookmarkPath, buffer, hash, stat.mtime);
            localFilesMeta.push({
              path: bookmarkPath,
              modified_at_ms: await this.reportedMtime(bookmarkPath, hash, stat.mtime, arrayBuffer),
              size_bytes: size,
              content_hash: hash,
              is_deleted: false,
            });
          }
        } catch (e: unknown) {
          console.error("Failed to stat or read bookmarks.json:", e);
        }
      }
    }

    // Explicitly include installed community plugins in sync — .obsidian/plugins/** is, like
    // bookmarks.json above, outside the vault index and unreachable via the Vault API, so this
    // walks it directly through the Adapter. See #7_플러그인_동기화_구현_계획.md.
    let rawPluginPaths: string[] = [];
    const scannedConfigVersions: Record<string, TombstoneVersion> = {};
    if (this.settings.syncPlugins) {
      const pluginsRoot = `${this.vault.configDir}/plugins`;

      // adapter.list() only returns one directory level, so recurse into each subfolder found.
      const collectFiles = async (dirPath: string): Promise<string[]> => {
        if (!(await this.vault.adapter.exists(dirPath))) return [];
        const { files, folders } = await this.vault.adapter.list(dirPath);
        const nested = await Promise.all(folders.map((f) => collectFiles(f)));
        return [...files, ...nested.flat()];
      };

      const communityPluginsPath = `${this.vault.configDir}/community-plugins.json`;
      const rawPluginFiles = await collectFiles(pluginsRoot);
      const communityPluginsExists = await this.vault.adapter.exists(communityPluginsPath);
      // Raw = every path actually on disk, unfiltered by ignorePatterns -- this is what the
      // deletion diff below compares against, deliberately kept separate from the
      // filterSyncablePluginPaths() output used for the actual content scan (see
      // detectRemovedPluginPaths()'s own comment for why: an ignorePatterns change must never look
      // like a deletion).
      rawPluginPaths = communityPluginsExists ? [...rawPluginFiles, communityPluginsPath] : rawPluginFiles;

      const allPluginFiles = filterSyncablePluginPaths(rawPluginPaths, {
        isIgnored: (p) => this.isIgnored(p),
        syncPluginData: this.settings.syncPluginData,
      });

      await mapWithConcurrency(allPluginFiles, SCAN_CONCURRENCY, async (path) => {
        try {
          const stat = await this.vault.adapter.stat(path);
          if (!stat) return;
          const arrayBuffer = await this.vault.adapter.readBinary(path);
          const { size, hash, buffer } = await this.getFileMetadataFromBuffer(arrayBuffer, path);
          maybeCacheWireBuffer(path, buffer, hash, stat.mtime);
          scannedConfigVersions[path] = keyFingerprint
            ? { mtime: stat.mtime, size: stat.size, hash: "", wireHash: hash, wireSize: size, keyFingerprint }
            : { mtime: stat.mtime, size: stat.size, hash };
          localFilesMeta.push({
            path,
            modified_at_ms: await this.reportedMtime(path, hash, stat.mtime, arrayBuffer),
            size_bytes: size,
            content_hash: hash,
            is_deleted: false,
          });
        } catch (e: unknown) {
          console.error(`Failed to stat or read plugin file ${path}:`, e);
        }
      });

      // Detect plugins removed locally since the last sync (no vault "delete" event fires for
      // config-dir paths, so this is the only way to notice) and fold them into the same
      // deletedFiles tombstone mechanism regular files already use -- everything downstream
      // (the tombstone loop right below, and the send/receive handling further down) needs no
      // changes to pick these up.
      for (const removedPath of detectRemovedPluginPaths(rawPluginPaths, this.lastKnownPluginPaths, (p) => this.isIgnored(p))) {
        const stamp = Date.now();
        this.deletedFiles[removedPath] = stamp;
        // Its version as of the last scan: the one this device had.
        const last = this.configScanVersions[removedPath];
        if (last) this.tombstoneVersions[removedPath] = { ...last, stamp };
        else delete this.tombstoneVersions[removedPath];
      }
    }

    // Add client-side deletion history (tombstones). Each carries base_hash: the server version
    // this device last had there (its merge base, or a server hash it saw but didn't adopt), ""
    // if unknown -- the server deletes only that version, or anything this device had synced as
    // of syncedChangeId, and sends back (as a conflict) any version this device never had.
    // Snapshot of the tombstones as they stand now -- taken BEFORE any await: the vault's
    // "delete"/"rename" handlers in main.ts keep writing to this same deletedFiles object, and a
    // tombstone added during the read below (or the Delta) isn't sent, so 3-1 must not clear it
    // as if the server had confirmed it.
    // main.ts makes no tombstone for an ignored path. One made before the path was ignored is
    // kept as it is (with its recorded version): not sent and not cleared below, so the user's
    // delete still applies once the path is no longer ignored.
    const snapshot = Object.entries(this.deletedFiles);
    // A path both scanned as a file and tombstoned: the server reads one entry per path, so only
    // one goes out. A tombstone from before the scan means the file was re-created since (where
    // no vault event cleared it, e.g. a config-dir file): the file is what's there, the tombstone
    // goes. One stamped during the scan means it was deleted after being read: the scan's entry
    // is stale, the tombstone stands.
    const scannedFilePaths = new Set(localFilesMeta.filter((f) => !f.is_deleted).map((f) => f.path));
    const recreated = new Set<string>();
    const deletedDuringScan = new Set<string>();
    for (const [p, ts] of snapshot) {
      if (!scannedFilePaths.has(p)) continue;
      if (tombstonesAtScanStart.get(p) === ts) {
        recreated.add(p);
        delete this.deletedFiles[p];
      } else {
        deletedDuringScan.add(p);
      }
    }
    if (deletedDuringScan.size > 0) {
      for (let i = localFilesMeta.length - 1; i >= 0; i--) {
        if (!localFilesMeta[i].is_deleted && deletedDuringScan.has(localFilesMeta[i].path)) localFilesMeta.splice(i, 1);
      }
    }
    // An ignored path's tombstone isn't sent either -- and so mustn't be cleared by 3-1 as if the
    // server had confirmed it (it's kept for when the path is no longer ignored).
    const sentDeletions = snapshot.filter(([p]) => !recreated.has(p) && !this.isIgnored(p));
    this.sentTombstones = new Map(sentDeletions);
    const tombstoneEntries = sentDeletions;
    // Each tombstone names the versions this device had: its merge base, and the deleted version
    // itself (local_hash, recorded when the delete happened -- see tombstoneVersions), so a
    // missing or wrong merge base (right after the upgrade, or another vault's from the old shared
    // store) doesn't stop the delete. The server refuses only a version this device had neither.
    const baseHashes =
      tombstoneEntries.length > 0 && this.lastSyncedHashStore
        ? await this.lastSyncedHashStore.getServerHashes(tombstoneEntries.map(([p]) => p))
        : new Map<string, string>();
    for (const [delPath, delTime] of tombstoneEntries) {
      // The deleted version itself, as the server stores it (the wire hash under E2EE -- only if
      // made with the current key).
      const recorded = this.tombstoneVersions[delPath];
      const v = recorded && recorded.stamp === delTime ? recorded : undefined;
      const localHash = v ? (keyFingerprint0 ? (v.keyFingerprint === keyFingerprint0 ? v.wireHash : undefined) : v.hash) : undefined;
      localFilesMeta.push({
        path: delPath,
        modified_at_ms: delTime,
        size_bytes: 0,
        content_hash: "",
        is_deleted: true,
        base_hash: baseHashes.get(delPath) ?? "",
        ...(localHash ? { local_hash: localHash } : {}),
      });
    }

    // 2. Send the delta comparison request
    const deltaRes = await this.transport.delta(vaultId, localFilesMeta, {
      syncedChangeId: this.syncedChangeId,
      ...(this.syncedChangeStamp !== undefined ? { syncedChangeStamp: this.syncedChangeStamp } : {}),
    });

    let uploadCount = 0;
    let downloadCount = 0;
    this.skippedDownloadPaths = new Set();
    this.unchangedDownloadPaths = new Set();
    this.inFullSync = true;
    this.uploadedHashByPath = new Map();
    let deleteCount = 0;

    // Every conflict the server reports is collected as a refused delete (shown as "restored"): the
    // server reports one only for a tombstone whose base_hash or local_hash is a version in that
    // path's history -- this device had a version there, and it has changed since. A refused
    // tombstone for a path this device never had a version of (a fresh note renamed away while
    // another device has its own file there) isn't reported; its server file just downloads.
    for (const p of deltaRes.conflicts ?? []) this.rejectedDeletions.add(p);
    for (const p of deltaRes.rejectedPaths ?? []) this.unstorablePaths.add(p);
    let needUploadList = deltaRes.needUpload.filter((p) => !this.isDisabledByOption(p));
    // An ignored path is never written or deleted here, whatever the server lists (it has one
    // from before it was ignored, or from another device -- e.g. this plugin's own data.json);
    // nor one whose sync option is off.
    let needDownloadList = deltaRes.needDownload.filter((f) => !this.isIgnored(f.path) && !this.isDisabledByOption(f.path));

    // A server-merged file with unsynced local edits must be uploaded (the server merges it with
    // its newer version) before it is downloaded -- downloading first would discard the edits.
    const editedServerMerged = new Set<string>();
    for (const f of needDownloadList) {
      if (!f.is_deleted && this.isServerMerged(f.path) && (await this.hasUnsyncedLocalEdit(f.path))) {
        editedServerMerged.add(f.path);
      }
    }
    if (editedServerMerged.size > 0) {
      needDownloadList = needDownloadList.filter((f) => !editedServerMerged.has(f.path));
      needUploadList = [...needUploadList, ...editedServerMerged];
    }

    // 3-1. Reconcile locally-deleted files against the server response and clean up local state
    const downloadPaths = new Set(needDownloadList.map((f) => f.path));
    for (const [delPath, sentTime] of sentDeletions) {
      const current = this.deletedFiles[delPath];
      if (current === undefined) {
        // Re-created mid-sync: the server still applied the delete, so the deleted note's merge
        // base goes (the new note gets its own on upload).
        if (!downloadPaths.has(delPath)) {
          this.lastSyncedHashStore?.delete(delPath);
          this.hashCache?.delete(delPath);
        }
        continue;
      }
      // Unchanged since it was sent -- a newer timestamp means it was deleted again mid-sync and
      // still has to go out with the next Delta.
      if (current !== sentTime) continue;
      if (!downloadPaths.has(delPath)) {
        delete this.deletedFiles[delPath];
        // Only now, with the delete confirmed: until then an undo/restore keeps its merge base.
        this.lastSyncedHashStore?.delete(delPath);
        this.hashCache?.delete(delPath);
        deleteCount++;
      }
    }

    // 3-2. Apply server-side deletions locally (downloading tombstones)
    // Deepest paths first: a folder whose files this same Delta deletes is empty by the time its
    // own deletion comes up (applyServerDeletion only removes an empty folder).
    const filesToDelete = needDownloadList.filter((f) => f.is_deleted).sort((a, b) => b.path.split("/").length - a.path.split("/").length);
    for (const fileMeta of filesToDelete) {
      if (await this.applyServerDeletion(fileMeta.path)) deleteCount++;
    }

    // After 3-2, so "reconciled" also means the server's deletions were applied (a queued deletion
    // push is then safely dropped).
    this.deltaCompleted = true;

    // Backfill merge bases: a scanned file the Delta neither uploads nor downloads has the very
    // content the server has -- record that as its base if it has none yet (a file synced before
    // bases were recorded, or whose store was lost). One batched read; after the first sync it
    // writes nothing.
    if (this.lastSyncedHashStore) {
      const differing = new Set([...deltaRes.needUpload, ...deltaRes.needDownload.map((f) => f.path)]);
      const inSync = localFilesMeta.filter((f) => !f.is_deleted && f.content_hash && !differing.has(f.path));
      if (inSync.length > 0) {
        // The merge base itself -- a record holding only a server hash (client-wins) still needs
        // one. In sync, the base is that hash: a different one is stale (e.g. another vault's,
        // imported from the pre-0.0.39 shared store) and is corrected.
        const known = await this.lastSyncedHashStore.getMany(inSync.map((f) => f.path));
        const missing = inSync.filter((f) => known.get(f.path) !== f.content_hash).map((f): [string, string] => [f.path, f.content_hash]);
        this.lastSyncedHashStore.setMany(missing);
      }
    }

    // 4 & 5. UploadFiles and DownloadFiles run concurrently, not sequentially -- a path is only
    // ever need-upload XOR need-download XOR neither (the server's Delta() resolves every path to
    // exactly one bucket via hash/mtime comparison, see pumice-server's service.py), so the two
    // sets are always disjoint and can never race on the same file. Each keeps its own in-pass
    // retry loop (a file that comes back with ack.ok === false, or a hash mismatch/save error on
    // download, is retried a couple more times *within this same sync call* before being given up
    // on -- previously a single per-file failure was only logged and silently dropped, so it took
    // a whole separate manual sync (a fresh Delta) to pick it back up).
    // Files only: a re-created-after-delete path is in localFilesMeta twice (its tombstone too), and
    // the tombstone's empty hash must not win.
    const liveFilesMeta = localFilesMeta.filter((f) => !f.is_deleted);
    const sizeByPath = new Map(liveFilesMeta.map((f) => [f.path, f.size_bytes]));
    const hashByPath = new Map(liveFilesMeta.map((f) => [f.path, f.content_hash]));
    const mtimeByPath = new Map(liveFilesMeta.map((f) => [f.path, f.modified_at_ms]));
    const filesToDownload = needDownloadList.filter((f) => !f.is_deleted);
    const downloadSizeByPath = new Map(filesToDownload.map((f) => [f.path, f.size_bytes]));

    const runUploads = async (): Promise<string[]> => {
      const UPLOAD_RETRY_ATTEMPTS = 2;
      let pathsToUpload = needUploadList;
      for (let attempt = 0; pathsToUpload.length > 0 && attempt <= UPLOAD_RETRY_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          const message = `Retrying ${pathsToUpload.length} failed upload(s), attempt ${attempt}/${UPLOAD_RETRY_ATTEMPTS}: ${formatPathList(pathsToUpload)}`;
          console.debug(message);
          this.onLog?.("debug", message);
          await new Promise((resolve) => window.setTimeout(resolve, 500 * attempt));
        }
        let uploadAcksProcessed = 0;
        const failedThisAttempt: string[] = [];
        const onUploadAck = (ack: { path: string; ok: boolean; error: string }): void => {
          const ackPath = ack.path;
          if (ack.ok) {
            uploadCount++;
            const tombstone = this.deletedFiles[ackPath];
            // Deleted/renamed locally while this upload was in flight (main.ts's handlers write the
            // same deletedFiles): the tombstone stays, so the next Delta removes the copy just
            // uploaded -- the merge base recorded below is what lets the server see it's this
            // device's own version.
            if (tombstone !== undefined && tombstone === this.sentTombstones.get(ackPath)) {
              delete this.deletedFiles[ackPath];
            }
            // Records this path as confirmed in sync (the "base" a future 3-way merge diffs
            // against) -- server now has exactly the content whose hash this is.
            const uploadedHash = this.uploadedHashByPath.get(ackPath) ?? hashByPath.get(ackPath);
            if (uploadedHash) this.lastSyncedHashStore?.set(ackPath, uploadedHash, mtimeByPath.get(ackPath));
          } else {
            console.error(`Upload failed for ${ackPath}: ${ack.error}`);
            failedThisAttempt.push(ackPath);
          }
          if (attempt === 0) this.reportProgress("upload", ++uploadAcksProcessed, pathsToUpload.length);
        };

        try {
          await this.uploadFileBatch(pathsToUpload, vaultId, scannedWireBuffers, sizeByPath, onUploadAck);
          pathsToUpload = failedThisAttempt;
        } catch (e: unknown) {
          // The whole batch/stream errored (e.g. connection drop mid-upload) rather than an
          // individual file coming back with ok=false -- every path in this attempt is unaccounted
          // for, so all of them are candidates for the next retry pass.
          console.error("Upload batch failed:", e);
        }
      }
      if (pathsToUpload.length > 0) {
        const message = `${pathsToUpload.length} upload(s) still failing after ${UPLOAD_RETRY_ATTEMPTS} in-sync retries: ${formatPathList(pathsToUpload)}`;
        console.warn(message);
        this.onLog?.("warn", message);
      }
      return pathsToUpload;
    };

    const runDownloads = async (): Promise<string[]> => {
      const DOWNLOAD_RETRY_ATTEMPTS = 2;
      // Same reasoning as uploads' MAX_FILES_PER_BATCH/BATCH_TARGET_BYTES: a DownloadFiles
      // request for the whole need-download list (thousands of files on a fresh vault's first
      // sync) used to be sent as one gRPC-Web call. Batching it means a batch's own failure
      // (server-side resource pressure from too many files in one request, a dropped
      // connection, etc.) only re-queues that batch on retry -- not the entire need-download
      // set, which previously failed identically on every retry with no way to make progress.
      const DOWNLOAD_BATCH_TARGET_BYTES = 20 * 1024 * 1024;
      const MAX_FILES_PER_DOWNLOAD_BATCH = 500;
      const pathsToDownload = filesToDownload.map((f) => f.path);
      const progressState = { done: 0, total: pathsToDownload.length };

      const { downloadedCount, failedPaths } = await runBatchedDownloads(
        pathsToDownload,
        downloadSizeByPath,
        (batchPaths) => this.downloadFileBatch(batchPaths, vaultId, progressState),
        {
          targetBytes: DOWNLOAD_BATCH_TARGET_BYTES,
          maxFiles: MAX_FILES_PER_DOWNLOAD_BATCH,
          retryAttempts: DOWNLOAD_RETRY_ATTEMPTS,
          onRetry: async (batchPaths, attempt) => {
            const message = `Retrying ${batchPaths.length} failed download(s), attempt ${attempt}/${DOWNLOAD_RETRY_ATTEMPTS}: ${formatPathList(batchPaths)}`;
            console.debug(message);
            this.onLog?.("debug", message);
            await new Promise((resolve) => window.setTimeout(resolve, 500 * attempt));
          },
        }
      );
      downloadCount += downloadedCount;

      if (failedPaths.length > 0) {
        const message = `${failedPaths.length} download(s) still failing after ${DOWNLOAD_RETRY_ATTEMPTS} in-sync retries: ${formatPathList(
          failedPaths.map((p) => {
            const reason = this.downloadFailureReasons.get(p);
            return reason ? `${p} (${reason})` : p;
          })
        )}`;
        console.warn(message);
        this.onLog?.("warn", message);
      }
      return failedPaths;
    };

    const [failedUploadPaths, failedDownloadPaths] = await Promise.all([runUploads(), runDownloads()]);
    this.failedDownloadPaths = new Set(failedDownloadPaths);

    // 6. Persist the updated deletion-history state
    await this.updateDeletedFiles(this.deletedFiles);

    // Persist this scan's raw plugin-path snapshot for next time's deletion diff -- deferred to
    // here (after the Delta round-trip and upload/download attempts, not right after the scan)
    // so a sync that fails partway through doesn't advance the snapshot past files that turn out
    // to still need a deletion tombstone next time. Only touched when syncPlugins is on: leaving
    // it untouched while off preserves the last-known state for whenever it's re-enabled, rather
    // than silently resetting it.
    if (this.settings.syncPlugins) {
      this.lastKnownPluginPaths = buildPluginSnapshot(rawPluginPaths, Date.now());
      this.configScanVersions = scannedConfigVersions;
      await this.updateLastKnownPluginPaths?.(this.lastKnownPluginPaths);
    }

    this.inFullSync = false;
    this.sentTombstones = new Map();
    // Everything this Delta asked for was applied -- every download, and every upload (a failed
    // upload left the server's version there unseen: this device skipped it as older) -- so this
    // device has now seen every server version up to that change id.
    if (this.failedDownloadPaths.size === 0 && failedUploadPaths.length === 0 && this.cursorBlockers.size === 0 && deltaRes.latestChangeId !== undefined) {
      this.newSyncedChangeId = deltaRes.latestChangeId;
      this.newSyncedChangeStamp = deltaRes.latestChangeStamp;
    }
    return {
      uploaded: uploadCount,
      // Only skips in downloads that were finally accepted -- a path whose batch failed for good was
      // never counted, so subtracting it would undercount (even below zero).
      downloaded: downloadCount - [...new Set([...this.skippedDownloadPaths, ...this.unchangedDownloadPaths])].filter((p) => !this.failedDownloadPaths.has(p)).length,
      deleted: deleteCount,
      failed: failedUploadPaths.length + failedDownloadPaths.length,
      updatedPluginIds: derivePluginIdsFromPaths(
        needDownloadList.map((f) => f.path),
        this.vault.configDir
      ),
    };
  }

  public async testConnection(): Promise<void> {
    await this.transport.ping();
  }

  // 2026-08 Obsidian core Sync WS fidelity follow-up (see
  // #11_websocket_동기화_프로토콜_설계.md's re-analysis) -- size/purge/usernames. No REST
  // equivalent exists for these (unlike history/restore above), so they go through the WS
  // transport directly rather than requestHttp().
  public async getVaultSize(): Promise<VaultSize> {
    return this.transport.size(this.vault.getName());
  }

  public async purgeVault(): Promise<PurgeResult> {
    return this.transport.purge(this.vault.getName());
  }

  public async getUsernames(): Promise<string[]> {
    return this.transport.getUsernames(this.vault.getName());
  }

  // fetch()-shaped wrapper around Obsidian's requestUrl -- required instead of fetch() for CORS-free
  // requests from a plugin, but its response shape (status/json/arrayBuffer already resolved,
  // throws by default) differs enough from fetch()'s Response that every call site below would
  // otherwise need rewriting. This adapter keeps them almost unchanged.
  private async httpFetch(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string | ArrayBuffer }
  ): Promise<{
    ok: boolean;
    status: number;
    statusText: string;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    json(): Promise<unknown>;
    arrayBuffer(): Promise<ArrayBuffer>;
  }> {
    const resp = await requestUrl({
      url,
      method: init?.method || "GET",
      headers: init?.headers,
      body: init?.body,
      throw: false,
    });
    return {
      ok: resp.status >= 200 && resp.status < 300,
      status: resp.status,
      statusText: "",
      headers: {
        get: (name: string) => resp.headers[name] ?? resp.headers[name.toLowerCase()] ?? null,
      },
      text: async () => resp.text,
      // RequestUrlResponse.json is typed `any` (parsed JSON is inherently arbitrary shape) --
      // explicit `unknown` keeps that from leaking past this wrapper's declared Promise<unknown>.
      json: async (): Promise<unknown> => resp.json as unknown,
      arrayBuffer: async () => resp.arrayBuffer,
    };
  }

  // Fetch the backup version history for a given file. 2026-08 WS history migration follow-up
  // (see #11_websocket_동기화_프로토콜_설계.md and llm-wiki/09-*.md) -- moved off REST
  // (requestHttp) onto the transport, since the server-side REST views this used to hit have
  // been removed in favor of the WS ops that already existed alongside them.
  public async getFileHistory(filePath: string): Promise<HistoryVersionEntry[]> {
    const vaultId = this.vault.getName();
    return this.transport.getHistory(vaultId, filePath);
  }

  // Download the binary content of a specific backup version ID.
  public async downloadHistoryVersion(filePath: string, historyId: number): Promise<ArrayBuffer> {
    const vaultId = this.vault.getName();
    const { data } = await this.transport.downloadHistoryVersion(vaultId, historyId);

    // History is stored server-side exactly as it was uploaded -- ciphertext when E2EE is on,
    // same as regular sync's UploadFiles/DownloadFiles. Every caller of this (version preview,
    // diff, copy) expects plaintext back, same as the regular download path already decrypts.
    return this.decryptUnlessPlainConfig(filePath, data);
  }

  // Download a specific backup version's data, restore it to the original path, and also ask the
  // server to record the restore so both sides stay in sync.
  public async restoreHistoryVersion(historyId: number, targetPath?: string): Promise<string> {
    const vaultId = this.vault.getName();

    // 1. Tell the server to restore (updates its own vault copy + DB metadata + records the
    // restore in history -- and now fires a change_notifier push, unlike the old REST view).
    await this.transport.restoreHistoryVersion(vaultId, historyId, targetPath || "");

    // 2. Fetch the version's actual bytes ourselves too, for an immediate local write rather
    // than waiting on that push round trip -- `path` is the server-resolved path (mirrors the
    // old REST download response's X-File-Path header) for when no targetPath was given.
    const { data, path: resolvedPath } = await this.transport.downloadHistoryVersion(vaultId, historyId, targetPath || "");
    const currentPath = targetPath || resolvedPath;
    if (!currentPath) {
      throw new Error("Failed to determine restore file path from server response.");
    }

    let arrayBuffer = data;
    // Same as downloadHistoryVersion: the backup is stored as ciphertext when E2EE is on, and
    // has to be decrypted before it's written back into the vault -- otherwise "restore" replaces
    // the note's actual content with raw ciphertext.
    arrayBuffer = await this.decryptUnlessPlainConfig(currentPath, arrayBuffer);

    // Write the restored data to the local filesystem
    await this.ensureFolderForPath(currentPath);

    // No explicit mtime here: a plain write already sets it to "now", which is what we want.
    await writeBinaryByPath(this.vault, currentPath, arrayBuffer);

    return currentPath;
  }

  private async computeHash(data: ArrayBuffer): Promise<string> {
    const hashBuffer = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
    return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, "0")).join("");
  }

  public getPublishHost(): string {
    const protocol = this.settings.useTls ? "https" : "http";
    return `${protocol}://${this.settings.serverHost}:${this.settings.serverPort}`;
  }

  // The {username} in the publish site URL (/publish/{username}/{vault}/...) has to be the username
  // the server actually recognizes for this token, not the userName setting (a free-text display
  // label) — if the two differ, the upload still succeeds (saved under the server-recognized name's
  // directory) but a link built from the display name points at the wrong (empty) directory. With
  // the master admin token, this resolves to the ADMIN_USER env var (or "admin" if unset).
  public async getAuthenticatedUsername(): Promise<string | null> {
    const url = `${this.getPublishHost()}/api/token/info`;
    // This is only used to build a display link (the site URL's username segment) — a nice-to-have,
    // not required for the modal to function (callers already fall back to the local settings-based
    // guess on any failure). Without a timeout, a slow or unreachable network stalls the whole
    // Publish modal for as long as the platform's own connection timeout (which can be tens of
    // seconds), even though nothing else here depends on this call succeeding. requestUrl has no
    // AbortSignal support, so this races it against a timeout instead of truly cancelling it --
    // enough to stop it from blocking the caller, even if the underlying request lingers.
    const timeoutPromise = new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 3000));
    try {
      const response = await Promise.race([this.httpFetch(url, { headers: { "obs-token": this.token } }), timeoutPromise]);
      if (!response || !response.ok) return null;
      const info = (await response.json()) as { username: string | null };
      return info.username;
    } catch {
      return null;
    }
  }

  /** Returns the hash it computed for the upload, so callers can seed a local hash cache with it
   *  for free — it's already unavoidable work, computed regardless of any caching layer. */
  public async publishFile(filePath: string, meta?: PublishFileMeta, remoteSite?: RemoteSite): Promise<string> {
    const siteId = remoteSite?.vaultId ?? this.vault.getName();
    const data = await readBinaryByPath(this.vault, filePath);
    // Same per-file upload size limit as core Publish (reverse-engineered from obsidian.asar:
    // 52428800 = rejected with a "TOOLARGE" error above 50MB).
    if (data.byteLength > 50 * 1024 * 1024) {
      throw new Error(t("plugins.publish.error-file-too-large", "File exceeds the 50MB limit: {{path}}", { path: filePath }));
    }
    const hash = await this.computeHash(data);

    const url = `${this.getPublishHost()}/api/upload`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: {
        "obs-token": this.token,
        "obs-id": siteId,
        "obs-path": encodeURIComponent(filePath),
        "obs-hash": hash,
        ...(remoteSite ? { "obs-owner": remoteSite.owner } : {}),
        ...(meta?.permalink ? { "obs-permalink": encodeURIComponent(meta.permalink) } : {}),
        ...(meta?.description ? { "obs-description": encodeURIComponent(meta.description) } : {}),
        ...(meta?.image ? { "obs-image": encodeURIComponent(meta.image) } : {}),
        ...(meta?.aliases && meta.aliases.length > 0
          ? { "obs-aliases": encodeURIComponent(JSON.stringify(meta.aliases)) } : {}),
      },
      body: data,
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Publish failed: ${response.status} ${response.statusText}\n${errText}`);
    }
    return hash;
  }

  public async unpublishFile(filePath: string, remoteSite?: RemoteSite): Promise<void> {
    const siteId = remoteSite?.vaultId ?? this.vault.getName();
    const url = `${this.getPublishHost()}/api/remove`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: filePath, id: siteId, token: this.token,
        ...(remoteSite ? { owner: remoteSite.owner } : {}),
      }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Unpublish failed: ${response.status} ${response.statusText}\n${errText}`);
    }
  }

  public async getPublishedFiles(remoteSite?: RemoteSite): Promise<string[]> {
    const vaultId = remoteSite?.vaultId ?? this.vault.getName();
    const protocol = this.settings.useTls ? "https" : "http";
    const url = `${protocol}://${this.settings.serverHost}:${this.settings.serverPort}/api/list`;
    const response = await this.httpFetch(url, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${this.token}`,
        "obs-id": vaultId,
        ...(remoteSite ? { "obs-owner": remoteSite.owner } : {}),
      },
    });
    if (!response.ok) return [];
    const res = (await response.json()) as { files?: { path: string }[] };
    return (res.files || []).map((f) => f.path);
  }

  /** Returns the full /api/list response (path + hash included). Used by PublishModal. */
  public async listFiles(remoteSite?: RemoteSite): Promise<Array<{ path: string; hash: string }>> {
    const vaultId = remoteSite?.vaultId ?? this.vault.getName();
    const protocol = this.settings.useTls ? "https" : "http";
    const url = `${protocol}://${this.settings.serverHost}:${this.settings.serverPort}/api/list`;
    const response = await this.httpFetch(url, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${this.token}`,
        "obs-id": vaultId,
        ...(remoteSite ? { "obs-owner": remoteSite.owner } : {}),
      },
    });
    if (!response.ok) return [];
    const res = (await response.json()) as { files?: { path: string; hash: string }[] };
    return res.files || [];
  }

  // apiPostBackend convention: body automatically includes {id, token}
  private async postToBackend<T = unknown>(endpoint: string, body: object): Promise<T> {
    const siteId = this.vault.getName();
    const url = `${this.getPublishHost()}/${endpoint}`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: siteId, token: this.token, ...body }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`${endpoint} failed: ${response.status}\n${errText}`);
    }
    return (await response.json()) as T;
  }

  // apiPostFrontend convention: body automatically includes {token}
  private async postToFrontend<T = unknown>(endpoint: string, body: object): Promise<T> {
    const url = `${this.getPublishHost()}/${endpoint}`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, ...body }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`${endpoint} failed: ${response.status}\n${errText}`);
    }
    return (await response.json()) as T;
  }

  // Download: POST /api/download with {id, token, path} → binary
  public async downloadPublishedFile(filePath: string, remoteSite?: RemoteSite): Promise<ArrayBuffer> {
    const siteId = remoteSite?.vaultId ?? this.vault.getName();
    const url = `${this.getPublishHost()}/api/download`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: siteId, token: this.token, path: filePath,
        ...(remoteSite ? { owner: remoteSite.owner } : {}),
      }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`download failed: ${response.status}\n${errText}`);
    }
    return response.arrayBuffer();
  }

  // Password: GET
  public async getPasswords(): Promise<{ name: string }[]> {
    const res = await this.postToBackend<{ pass?: { name: string }[] }>("api/password", {});
    return res.pass || [];
  }

  // Password: ADD
  public async addPassword(name: string, pw: string): Promise<void> {
    await this.postToBackend("api/password", { name, pw });
  }

  // Password: DEL
  public async deletePassword(name: string): Promise<void> {
    await this.postToBackend("api/password", { del: name });
  }

  // Site options: first batch of real Obsidian's "Change site options" dialog (see
  // 25_사이트_옵션_1차_구현.md). GET (empty body) and SET (partial patch) share one endpoint,
  // matching the server's own get-current-or-merge-and-return-current convention.
  public async getSiteOptions(): Promise<PublishSiteOptions> {
    const res = await this.postToBackend<{ options: PublishSiteOptions }>("api/options", {});
    return res.options;
  }

  public async setSiteOptions(options: Partial<PublishSiteOptions>): Promise<PublishSiteOptions> {
    const res = await this.postToBackend<{ options: PublishSiteOptions }>("api/options", { options });
    return res.options;
  }

  // Custom domain (see 26_커스텀_도메인_지원.md) -- unblocks publish.js/googleAnalytics, which
  // real Obsidian only activates once a custom domain is configured. Matches real Obsidian's own
  // apiCustomUrl(url, redirect): POST /api/customurl {token, id, host, url, redirect}, GET (no
  // url) / SET (with url) sharing one endpoint, same convention as site options above. `host` is
  // this client's own server instance host:port -- same as setSlug, received by the server but
  // not stored/used.
  public async getCustomDomain(): Promise<CustomDomainConfig> {
    return this.postToBackend<CustomDomainConfig>("api/customurl", {});
  }

  public async setCustomDomain(url: string, redirect: boolean): Promise<CustomDomainConfig> {
    const host = `${this.settings.serverHost}:${this.settings.serverPort}`;
    return this.postToBackend<CustomDomainConfig>("api/customurl", { host, url, redirect });
  }

  // Slug: GET slugs map
  public async getSlugs(): Promise<Record<string, string>> {
    const vaultName = this.vault.getName();
    const res = await this.postToFrontend<Record<string, string>>("api/slugs", { ids: [vaultName] });
    return res;
  }

  // Slug: SET slug
  public async setSlug(slug: string): Promise<void> {
    const vaultName = this.vault.getName();
    const host = `${this.settings.serverHost}:${this.settings.serverPort}`;
    await this.postToFrontend("api/slug", { id: vaultName, host, slug });
  }

  // Slug: CHECK slug
  public async checkSlug(slug: string): Promise<{ id: string; slug: string; host: string }> {
    return this.postToFrontend<{ id: string; slug: string; host: string }>("api/site", { slug });
  }

  // Share: LIST
  public async getShares(): Promise<{ uid: string; email: string; name: string; accepted: boolean }[]> {
    const vaultName = this.vault.getName();
    const url = `${this.getPublishHost()}/publish/share/list`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, site_uid: vaultName }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`share/list failed: ${response.status}\n${errText}`);
    }
    const res = (await response.json()) as { shares?: { uid: string; email: string; name: string; accepted: boolean }[] };
    return res.shares || [];
  }

  // Share: INVITE
  public async inviteShare(email: string): Promise<void> {
    const vaultName = this.vault.getName();
    const url = `${this.getPublishHost()}/publish/share/invite`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, site_uid: vaultName, email }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`share/invite failed: ${response.status}\n${errText}`);
    }
  }

  // Share: REMOVE
  public async removeShare(shareUid: string): Promise<void> {
    const vaultName = this.vault.getName();
    const url = `${this.getPublishHost()}/publish/share/remove`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, site_uid: vaultName, share_uid: shareUid }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`share/remove failed: ${response.status}\n${errText}`);
    }
  }

  // Share: ACCEPT
  public async acceptShare(code: string): Promise<void> {
    const url = `${this.getPublishHost()}/publish/share/accept`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, code }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`share/accept failed: ${response.status}\n${errText}`);
    }
  }

  // Share: MINE -- Publish sites this account has been added as an accepted collaborator on
  // (across every owner, not just this vault's own). GET+Bearer+silent-[]-on-failure, same
  // convention as listSharedWithMe() below (a list endpoint), not the POST convention the other
  // Share: * methods above use.
  public async getMyShares(): Promise<Array<RemoteSite & { siteName: string }>> {
    const url = `${this.getPublishHost()}/publish/share/mine`;
    const response = await this.httpFetch(url, {
      method: "GET",
      headers: { "Authorization": `Bearer ${this.token}` },
    });
    if (!response.ok) return [];
    const res = (await response.json()) as { sites?: { owner: string; vault_id: string; site_name: string }[] };
    return (res.sites || []).map((s) => ({ owner: s.owner, vaultId: s.vault_id, siteName: s.site_name }));
  }

  // ─── Vault sync sharing (see 14_vault_sharing_설계.md) ────────────────────────────────────
  // Distinct from Share: LIST/INVITE/REMOVE/ACCEPT above, which grant access to a *published
  // site*, not to the vault's own sync data. Owner-only (invite/list/remove) vs.
  // self-acting (leave/sharedWithMe) mirrors web.py's VaultContext-scoped vs. plain-authenticated
  // route split.

  public async inviteVaultShare(email: string): Promise<void> {
    const url = `${this.getPublishHost()}/api/vault/share/invite`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, vault_id: this.vault.getName(), email }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`vault/share/invite failed: ${response.status}\n${errText}`);
    }
  }

  public async listVaultShares(): Promise<{ uid: string; email: string; accepted: boolean; createdAtMs: number }[]> {
    const url = `${this.getPublishHost()}/api/vault/share/list`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, vault_id: this.vault.getName() }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`vault/share/list failed: ${response.status}\n${errText}`);
    }
    const res = (await response.json()) as { shares?: { uid: string; email: string; accepted: boolean; createdAtMs: number }[] };
    return res.shares || [];
  }

  public async removeVaultShare(shareUid: string): Promise<void> {
    const url = `${this.getPublishHost()}/api/vault/share/remove`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, vault_id: this.vault.getName(), share_uid: shareUid }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`vault/share/remove failed: ${response.status}\n${errText}`);
    }
  }

  // The caller here (not the vault's owner -- this is what makes it different from
  // removeVaultShare above) is leaving a vault shared TO them, identified by the owner's own
  // account name plus this local folder's name (still the vault_id convention, see
  // settings.ts's sharedVaultOwner).
  public async leaveSharedVault(ownerUsername: string): Promise<void> {
    const url = `${this.getPublishHost()}/api/vault/share/leave`;
    const response = await this.httpFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: this.token, ownerUsername, vaultId: this.vault.getName() }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`vault/share/leave failed: ${response.status}\n${errText}`);
    }
  }

  public async listSharedWithMe(): Promise<{ ownerUsername: string; vaultId: string; accepted: boolean; createdAtMs: number }[]> {
    const url = `${this.getPublishHost()}/api/vault/shared-with-me`;
    const response = await this.httpFetch(url, {
      method: "GET",
      headers: { "Authorization": `Bearer ${this.token}` },
    });
    if (!response.ok) return [];
    const res = (await response.json()) as { vaults?: { ownerUsername: string; vaultId: string; accepted: boolean; createdAtMs: number }[] };
    return res.vaults || [];
  }
}
