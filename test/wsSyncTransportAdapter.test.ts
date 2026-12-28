import { describe, expect, it, vi } from "vitest";
import { WsSyncTransportAdapter } from "../src/wsSyncTransportAdapter";
import type { StreamFrame } from "../src/wsTransport";

// Only the surface WsSyncTransportAdapter actually calls -- avoids needing a real WsSyncTransport
// + fake socket setup (already covered by wsTransport.test.ts) for what's purely a translation
// layer between SyncTransport's shape and WsSyncTransport's.
function fakeWs() {
  return {
    request: vi.fn(),
    requestStream: vi.fn(),
    pushFile: vi.fn(),
  };
}

describe("WsSyncTransportAdapter.delta", () => {
  it("translates the request/response shape between snake_case wire fields and the WS camelCase payload", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({
      needUpload: ["a.md"],
      needDownload: [{ path: "b.md", modifiedAtMs: 1000, sizeBytes: 5, contentHash: "h", isDeleted: false }],
    });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.delta("vault1", [
      { path: "local.md", modified_at_ms: 2000, size_bytes: 3, content_hash: "lh", is_deleted: false },
    ]);

    expect(ws.request).toHaveBeenCalledWith("delta_req", {
      vaultId: "vault1",
      localFiles: [{ path: "local.md", modifiedAtMs: 2000, sizeBytes: 3, contentHash: "lh", isDeleted: false }],
    });
    expect(result).toEqual({
      needUpload: ["a.md"],
      needDownload: [{ path: "b.md", modified_at_ms: 1000, size_bytes: 5, content_hash: "h", is_deleted: false }],
      conflicts: [],
      rejectedPaths: [],
      latestChangeId: undefined,
      latestChangeStamp: undefined,
    });
  });
});

describe("WsSyncTransportAdapter.delta -- conditional deletes", () => {
  it("sends a tombstone's baseHash and the request's syncedChangeId, and reads back conflicts and latestChangeId", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ needUpload: [], needDownload: [], conflicts: ["gone.md"], latestChangeId: 42, latestChangeStamp: 4242 });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.delta(
      "vault1",
      [{ path: "gone.md", modified_at_ms: 9, size_bytes: 0, content_hash: "", is_deleted: true, base_hash: "b1", local_hash: "l1" }],
      { syncedChangeId: 7, syncedChangeStamp: 707 }
    );

    expect(ws.request).toHaveBeenCalledWith("delta_req", {
      vaultId: "vault1",
      syncedChangeId: 7,
      syncedChangeStamp: 707,
      localFiles: [{ path: "gone.md", modifiedAtMs: 9, sizeBytes: 0, contentHash: "", isDeleted: true, baseHash: "b1", localHash: "l1" }],
    });
    expect(result.conflicts).toEqual(["gone.md"]);
    expect(result.latestChangeId).toBe(42);
    expect(result.latestChangeStamp).toBe(4242);
  });

  it("an older server's reply (no conflicts/latestChangeId) reads as none", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ needUpload: [], needDownload: [] });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.delta("vault1", []);

    expect(result.conflicts).toEqual([]);
    expect(result.latestChangeId).toBeUndefined();
    expect(result.rejectedPaths).toEqual([]);
  });

  it("reads back the paths the server can't store (rejectedPaths)", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ needUpload: [], needDownload: [], rejectedPaths: ["note .md "] });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.delta("vault1", []);

    expect(result.rejectedPaths).toEqual(["note .md "]);
  });
});

describe("WsSyncTransportAdapter.uploadBatch", () => {
  // PR6 of #14_옵시디언싱크_정렬_구현계획.md: the wire protocol dropped the batch-upload op, so
  // this now loops pushFile() once per file -- these tests pin that translation, not pushFile()
  // itself (already covered by wsTransport.test.ts).

  it("calls pushFile once per file, in order, and translates each result back through onAck", async () => {
    const ws = fakeWs();
    ws.pushFile.mockResolvedValueOnce({ ok: true, needData: true, error: "" });
    ws.pushFile.mockResolvedValueOnce({ ok: false, needData: true, error: "boom" });
    const adapter = new WsSyncTransportAdapter(ws as any);
    const acks: unknown[] = [];

    const data = new TextEncoder().encode("hello").buffer;
    await adapter.uploadBatch(
      "vault1",
      [
        { path: "a.md", data, contentHash: "h1", mtimeMs: 123 },
        { path: "b.md", data, contentHash: "h2", mtimeMs: 456 },
      ],
      (ack) => acks.push(ack)
    );

    expect(ws.pushFile).toHaveBeenNthCalledWith(1, "vault1", {
      path: "a.md", totalBytes: 5, modifiedAtMs: 123, data: expect.any(Uint8Array), contentHash: "h1",
    });
    expect(ws.pushFile).toHaveBeenNthCalledWith(2, "vault1", {
      path: "b.md", totalBytes: 5, modifiedAtMs: 456, data: expect.any(Uint8Array), contentHash: "h2",
    });
    expect(acks).toEqual([
      { path: "a.md", ok: true, error: "" },
      { path: "b.md", ok: false, error: "boom" },
    ]);
  });
});

describe("WsSyncTransportAdapter.downloadBatch", () => {
  it("assembles header/binary/eof frames per path and calls onFile once each", async () => {
    const ws = fakeWs();
    ws.requestStream.mockImplementation(async (_op: string, _payload: unknown, onFrame: (f: StreamFrame) => void) => {
      // Sequential, one file fully open (header..eof) at a time -- pumice-server guarantees
      // this across an entire batch (see _stream_download_file's write_lock scope), precisely
      // so raw binary frames -- which carry no per-chunk path tag -- are never ambiguous about
      // which file they belong to.
      onFrame({ kind: "json", op: "file_chunk_header", payload: { vaultId: "vault1", path: "a.md", totalBytes: 3, modifiedAtMs: 10 } });
      onFrame({ kind: "binary", data: new TextEncoder().encode("AAA").buffer });
      onFrame({ kind: "json", op: "file_chunk_eof", payload: { path: "a.md", contentHash: "ha" } });
      onFrame({ kind: "json", op: "file_chunk_header", payload: { vaultId: "vault1", path: "b.md", totalBytes: 3, modifiedAtMs: 20 } });
      onFrame({ kind: "binary", data: new TextEncoder().encode("BBB").buffer });
      onFrame({ kind: "json", op: "file_chunk_eof", payload: { path: "b.md", contentHash: "hb" } });
    });
    const adapter = new WsSyncTransportAdapter(ws as any);
    const received: unknown[] = [];

    const result = await adapter.downloadBatch("vault1", ["a.md", "b.md"], async (file) => {
      received.push({ path: file.path, mtimeMs: file.mtimeMs, contentHash: file.contentHash, text: new TextDecoder().decode(file.data) });
      return true;
    });

    expect(received).toEqual([
      { path: "a.md", mtimeMs: 10, contentHash: "ha", text: "AAA" },
      { path: "b.md", mtimeMs: 20, contentHash: "hb", text: "BBB" },
    ]);
    expect(result).toEqual({ downloadedCount: 2, failedPaths: [] });
  });

  it("ignores an eof whose path doesn't match the currently-open file instead of misattributing data", async () => {
    // Defensive only -- the server guarantees this can't happen (see the other test's comment),
    // but if it ever did, silently dropping the mismatched frame beats corrupting a file.
    const ws = fakeWs();
    ws.requestStream.mockImplementation(async (_op: string, _payload: unknown, onFrame: (f: StreamFrame) => void) => {
      onFrame({ kind: "json", op: "file_chunk_header", payload: { vaultId: "v", path: "a.md", totalBytes: 3, modifiedAtMs: 1 } });
      onFrame({ kind: "binary", data: new TextEncoder().encode("AAA").buffer });
      onFrame({ kind: "json", op: "file_chunk_eof", payload: { path: "wrong.md", contentHash: "h" } });
    });
    const adapter = new WsSyncTransportAdapter(ws as any);
    const received: unknown[] = [];

    const result = await adapter.downloadBatch("v", ["a.md"], async (file) => {
      received.push(file.path);
      return true;
    });

    expect(received).toEqual([]);
    expect(result).toEqual({ downloadedCount: 0, failedPaths: [] });
  });

  it("waits for onFile's own async work before resolving, and tallies failures from its return value", async () => {
    const ws = fakeWs();
    ws.requestStream.mockImplementation(async (_op: string, _payload: unknown, onFrame: (f: StreamFrame) => void) => {
      onFrame({ kind: "json", op: "file_chunk_header", payload: { vaultId: "v", path: "a.md", totalBytes: 1, modifiedAtMs: 1 } });
      onFrame({ kind: "binary", data: new Uint8Array([1]).buffer });
      onFrame({ kind: "json", op: "file_chunk_eof", payload: { path: "a.md", contentHash: "h" } });
    });
    const adapter = new WsSyncTransportAdapter(ws as any);

    let resolveOnFile!: (v: boolean) => void;
    const onFilePromise = new Promise<boolean>((resolve) => (resolveOnFile = resolve));
    let settledBeforeReturn = false;
    const resultPromise = adapter.downloadBatch("v", ["a.md"], async () => {
      const ok = await onFilePromise;
      settledBeforeReturn = true;
      return ok;
    });

    // requestStream's mock has already "completed" by this point (it's not artificially async),
    // but onFile is still pending -- downloadBatch must not resolve until it does.
    await Promise.resolve();
    expect(settledBeforeReturn).toBe(false);

    resolveOnFile(false);
    const result = await resultPromise;

    expect(settledBeforeReturn).toBe(true);
    expect(result).toEqual({ downloadedCount: 0, failedPaths: ["a.md"] });
  });
});

describe("WsSyncTransportAdapter.ping", () => {
  it("sends a ping request", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({});
    const adapter = new WsSyncTransportAdapter(ws as any);

    await adapter.ping();

    expect(ws.request).toHaveBeenCalledWith("ping", {});
  });
});

// 2026-08 Obsidian core Sync WS fidelity follow-up (see
// #11_websocket_동기화_프로토콜_설계.md's re-analysis) -- size/purge/usernames.

describe("WsSyncTransportAdapter.size", () => {
  it("sends size_req and returns the vault/total/limit bytes", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ vaultSizeBytes: 100, totalSizeBytes: 300, limitBytes: -1 });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.size("vault1");

    expect(ws.request).toHaveBeenCalledWith("size_req", { vaultId: "vault1" });
    expect(result).toEqual({ vaultSizeBytes: 100, totalSizeBytes: 300, limitBytes: -1 });
  });
});

describe("WsSyncTransportAdapter.purge", () => {
  it("sends purge_req and returns ok/error", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ ok: true, error: "" });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.purge("vault1");

    expect(ws.request).toHaveBeenCalledWith("purge_req", { vaultId: "vault1" });
    expect(result).toEqual({ ok: true, error: "" });
  });
});

describe("WsSyncTransportAdapter.getUsernames", () => {
  it("sends usernames_req and returns the usernames list", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ usernames: ["alice"] });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.getUsernames("vault1");

    expect(ws.request).toHaveBeenCalledWith("usernames_req", { vaultId: "vault1" });
    expect(result).toEqual(["alice"]);
  });
});

// 2026-08 WS history migration follow-up (see #11_websocket_동기화_프로토콜_설계.md and
// llm-wiki/09-*.md) -- history/restore move off REST onto this transport.

describe("WsSyncTransportAdapter.getHistory", () => {
  it("sends history_req and translates versions back to snake_case", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({
      versions: [
        { historyId: 1, modifiedAtMs: 1000, sizeBytes: 5, contentHash: "h1", deviceName: "PC", userName: "Alice", deleted: false, relatedPath: null },
        { historyId: 2, modifiedAtMs: 2000, sizeBytes: 0, contentHash: "", deviceName: "PC", userName: "Alice", deleted: true, relatedPath: "old.md" },
      ],
    });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.getHistory("vault1", "note.md");

    expect(ws.request).toHaveBeenCalledWith("history_req", { vaultId: "vault1", path: "note.md" });
    expect(result).toEqual([
      { history_id: 1, modified_at_ms: 1000, size_bytes: 5, content_hash: "h1", device_name: "PC", user_name: "Alice", deleted: false, related_path: null },
      { history_id: 2, modified_at_ms: 2000, size_bytes: 0, content_hash: "", device_name: "PC", user_name: "Alice", deleted: true, related_path: "old.md" },
    ]);
  });
});

describe("WsSyncTransportAdapter.restoreHistoryVersion", () => {
  it("sends restore_req with the given path and returns ok/error", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ ok: true, error: "" });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.restoreHistoryVersion("vault1", 42, "note.md");

    expect(ws.request).toHaveBeenCalledWith("restore_req", { vaultId: "vault1", historyId: 42, path: "note.md" });
    expect(result).toEqual({ ok: true, error: "" });
  });

  it("defaults path to an empty string when not given, letting the server resolve it", async () => {
    const ws = fakeWs();
    ws.request.mockResolvedValue({ ok: true, error: "" });
    const adapter = new WsSyncTransportAdapter(ws as any);

    await adapter.restoreHistoryVersion("vault1", 42);

    expect(ws.request).toHaveBeenCalledWith("restore_req", { vaultId: "vault1", historyId: 42, path: "" });
  });
});

describe("WsSyncTransportAdapter.downloadHistoryVersion", () => {
  it("assembles header/binary/eof frames into data + the server-resolved path + contentHash", async () => {
    const ws = fakeWs();
    ws.requestStream.mockImplementation(async (_op: string, payload: unknown, onFrame: (f: StreamFrame) => void) => {
      expect(payload).toEqual({ vaultId: "vault1", historyId: 42, path: "" });
      onFrame({ kind: "json", op: "file_chunk_header", payload: { vaultId: "vault1", path: "note.md", totalBytes: 3, modifiedAtMs: 10 } });
      onFrame({ kind: "binary", data: new TextEncoder().encode("abc").buffer });
      onFrame({ kind: "json", op: "file_chunk_eof", payload: { path: "note.md", contentHash: "h1" } });
    });
    const adapter = new WsSyncTransportAdapter(ws as any);

    const result = await adapter.downloadHistoryVersion("vault1", 42);

    expect(ws.requestStream).toHaveBeenCalledWith("history_dl_req", { vaultId: "vault1", historyId: 42, path: "" }, expect.any(Function));
    expect(result.path).toBe("note.md");
    expect(result.contentHash).toBe("h1");
    expect(new TextDecoder().decode(result.data)).toBe("abc");
  });

  it("passes a given path through as the restore-target override", async () => {
    const ws = fakeWs();
    ws.requestStream.mockImplementation(async (_op: string, _payload: unknown, onFrame: (f: StreamFrame) => void) => {
      onFrame({ kind: "json", op: "file_chunk_header", payload: { vaultId: "vault1", path: "renamed.md", totalBytes: 0, modifiedAtMs: 0 } });
      onFrame({ kind: "json", op: "file_chunk_eof", payload: { path: "renamed.md", contentHash: "" } });
    });
    const adapter = new WsSyncTransportAdapter(ws as any);

    await adapter.downloadHistoryVersion("vault1", 42, "renamed.md");

    expect(ws.requestStream).toHaveBeenCalledWith("history_dl_req", { vaultId: "vault1", historyId: 42, path: "renamed.md" }, expect.any(Function));
  });
});
