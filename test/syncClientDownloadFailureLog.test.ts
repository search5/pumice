import { describe, expect, it, vi } from "vitest";
import { SyncClient } from "../src/syncClient";
import { getDefaultSettings } from "../src/settings";
import type { SyncLogCallback } from "../src/syncClient";
import { fakeFileManager, fakeTransport, fakeVault, sha256, type FakeVault } from "./syncClientTestUtils";

// docs/specs/download-failure-reasons.md: a download that fails says why in the sync diagnostics log
// (onLog), once per path and reason per sync -- on mobile there is no console to read it from.

const PATH = "고해성사란 무엇인가?.md";
const content = new TextEncoder().encode("154 bytes of a note").buffer;

type Entry = { level: string; message: string };

function makeLoggedClient(transport: ReturnType<typeof fakeTransport>, vault: FakeVault, logs: Entry[]): SyncClient {
  const onLog: SyncLogCallback = (level, message) => {
    logs.push({ level, message });
  };
  return new SyncClient(
    transport,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vault as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fakeFileManager() as any,
    "/plugins/pumice",
    "test-token",
    { ...getDefaultSettings(vault.configDir), e2eePassword: "" },
    {},
    async () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    onLog
  );
}

// Same contract as WsSyncTransportAdapter.downloadBatch: onFile false or throwing -> a failed path.
function downloadingTransport(serverHash: string, wireHash: (attempt: number) => string) {
  let attempt = 0;
  return fakeTransport({
    delta: vi.fn(async () => ({
      needUpload: [],
      needDownload: [{ path: PATH, modified_at_ms: 1, size_bytes: content.byteLength, content_hash: serverHash, is_deleted: false }],
    })),
    downloadBatch: vi.fn(async (_vaultId, paths, onFile) => {
      attempt++;
      try {
        const ok = await onFile({ path: paths[0], mtimeMs: 1, data: content, contentHash: wireHash(attempt) });
        return { downloadedCount: ok ? 1 : 0, failedPaths: ok ? [] : [paths[0]] };
      } catch {
        return { downloadedCount: 0, failedPaths: [paths[0]] };
      }
    }),
  });
}

const failureLines = (logs: Entry[]) => logs.filter((l) => l.message.startsWith("Download of "));
const summaryLines = (logs: Entry[]) => logs.filter((l) => l.message.includes("still failing"));

describe("download failure reasons in the diagnostics log", () => {
  it("logs a hash mismatch with both hashes, once for the three attempts of one sync", async () => {
    const realHash = await sha256(content);
    const transport = downloadingTransport(realHash, () => "f".repeat(64));
    const logs: Entry[] = [];
    const client = makeLoggedClient(transport, fakeVault(), logs);

    const result = await client.sync();

    expect(result.failed).toBe(1);
    expect(transport.downloadBatch).toHaveBeenCalledTimes(3);
    const lines = failureLines(logs);
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe("warn");
    expect(lines[0].message).toContain(PATH);
    expect(lines[0].message).toContain(realHash.slice(0, 12));
    expect(lines[0].message).toContain("f".repeat(12));
  });

  it("logs the exception text when writing the file throws", async () => {
    const realHash = await sha256(content);
    const vault = fakeVault();
    vault.createBinary.mockRejectedValue(new Error("EACCES: permission denied"));
    vault.adapter.writeBinary.mockRejectedValue(new Error("EACCES: permission denied, open '고해성사란 무엇인가?.md'"));
    const transport = downloadingTransport(realHash, () => realHash);
    const logs: Entry[] = [];

    const result = await makeLoggedClient(transport, vault, logs).sync();

    expect(result.failed).toBe(1);
    const lines = failureLines(logs);
    expect(lines).toHaveLength(1);
    expect(lines[0].message).toContain(PATH);
    expect(lines[0].message).toContain("EACCES: permission denied");
  });

  it("adds the last reason to the still-failing summary line", async () => {
    const realHash = await sha256(content);
    const transport = downloadingTransport(realHash, () => "e".repeat(64));
    const logs: Entry[] = [];

    await makeLoggedClient(transport, fakeVault(), logs).sync();

    const [summary] = summaryLines(logs);
    expect(summary.level).toBe("warn");
    expect(summary.message).toContain(`${PATH} (`);
    expect(summary.message).toContain("does not match");
  });

  it("logs a new line when the reason changes between attempts", async () => {
    const realHash = await sha256(content);
    // attempt 1 and 3: wrong hash; attempt 2: the right one but the write throws.
    const vault = fakeVault();
    let writes = 0;
    vault.createBinary.mockImplementation(async () => {
      writes++;
      throw new Error("disk full");
    });
    vault.adapter.writeBinary.mockImplementation(async () => {
      throw new Error("disk full");
    });
    const transport = downloadingTransport(realHash, (attempt) => (attempt === 2 ? realHash : "a".repeat(64)));
    const logs: Entry[] = [];

    await makeLoggedClient(transport, vault, logs).sync();

    expect(writes).toBeGreaterThan(0);
    const lines = failureLines(logs).map((l) => l.message);
    expect(lines).toHaveLength(2);
    expect(lines.some((m) => m.includes("does not match"))).toBe(true);
    expect(lines.some((m) => m.includes("disk full"))).toBe(true);
  });

  it("a download that works logs no failure line", async () => {
    const realHash = await sha256(content);
    const transport = downloadingTransport(realHash, () => realHash);
    const logs: Entry[] = [];

    const result = await makeLoggedClient(transport, fakeVault(), logs).sync();

    expect(result.failed).toBe(0);
    expect(failureLines(logs)).toEqual([]);
    expect(summaryLines(logs)).toEqual([]);
  });

  it("a file that fails once and then succeeds is logged but is not in the summary", async () => {
    const realHash = await sha256(content);
    const transport = downloadingTransport(realHash, (attempt) => (attempt === 1 ? "c".repeat(64) : realHash));
    const logs: Entry[] = [];

    const result = await makeLoggedClient(transport, fakeVault(), logs).sync();

    expect(result.failed).toBe(0);
    expect(failureLines(logs)).toHaveLength(1);
    expect(summaryLines(logs)).toEqual([]);
  });

  it("works the same without a log callback", async () => {
    const realHash = await sha256(content);
    const transport = downloadingTransport(realHash, () => "d".repeat(64));
    const client = new SyncClient(
      transport,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeVault() as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeFileManager() as any,
      "/plugins/pumice",
      "test-token",
      { ...getDefaultSettings(".obsidian"), e2eePassword: "" },
      {},
      async () => {}
    );

    const result = await client.sync();

    expect(result.failed).toBe(1);
  });
});
