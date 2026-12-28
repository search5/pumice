import { describe, expect, it } from "vitest";
import { decideAfterFullSync, MAX_PUSH_FOLLOW_UP_SYNCS, pruneCoveredPushes } from "../src/pushQueuePolicy";

const base = { unloading: false, queuedSync: false, reconciled: true, pendingCount: 0, followUpsInARow: 0 };

describe("decideAfterFullSync", () => {
  it("does nothing once the plugin is unloading", () => {
    expect(decideAfterFullSync({ ...base, unloading: true, queuedSync: true, pendingCount: 3 }).action).toBe("none");
  });

  it("runs an explicitly queued sync first (the follow-up count is kept while pushes are pending)", () => {
    expect(decideAfterFullSync({ ...base, queuedSync: true, pendingCount: 2, followUpsInARow: 1 })).toEqual({
      action: "run-queued-sync",
      followUpsInARow: 1,
    });
  });

  it("drains the queue when the sync never completed its Delta (threw, or returned early without a token)", () => {
    expect(decideAfterFullSync({ ...base, reconciled: false, pendingCount: 1 })).toEqual({ action: "drain", followUpsInARow: 0 });
  });

  it("does not drain after a sync whose Delta completed but some files failed -- that Delta still reconciled the rest", () => {
    // reconciled = client.sync() returned, regardless of result.failed.
    expect(decideAfterFullSync({ ...base, reconciled: true, pendingCount: 1 }).action).toBe("follow-up-sync");
  });

  it("does nothing and resets the count when no pushes arrived during a successful sync", () => {
    expect(decideAfterFullSync({ ...base, followUpsInARow: 1 })).toEqual({ action: "none", followUpsInARow: 0 });
  });

  it("runs one follow-up full sync for pushes that arrived during a successful sync", () => {
    expect(decideAfterFullSync({ ...base, pendingCount: 2 })).toEqual({ action: "follow-up-sync", followUpsInARow: 1 });
  });

  it("stops chaining immediate full syncs at the cap and defers one instead -- never replays queued pushes", () => {
    // Pushes keep arriving during every follow-up (another device saving constantly): without a cap
    // this would chain full vault syncs back to back forever; replaying the queue one by one instead
    // could act on pushes the follow-up's own Delta already reconciled (stale deletions).
    let state = { ...base, pendingCount: 1 };
    const actions: string[] = [];
    for (let i = 0; i < MAX_PUSH_FOLLOW_UP_SYNCS + 3; i++) {
      const decision = decideAfterFullSync(state);
      actions.push(decision.action);
      state = { ...state, followUpsInARow: decision.followUpsInARow };
    }
    expect(actions.filter((a) => a === "follow-up-sync")).toHaveLength(MAX_PUSH_FOLLOW_UP_SYNCS);
    expect(actions.slice(MAX_PUSH_FOLLOW_UP_SYNCS).every((a) => a === "deferred-sync")).toBe(true);
    expect(actions).not.toContain("drain");
  });

  it("starts counting again once a sync finishes with no pushes left", () => {
    const quiet = decideAfterFullSync({ ...base, followUpsInARow: MAX_PUSH_FOLLOW_UP_SYNCS });
    expect(quiet.followUpsInARow).toBe(0);
    expect(decideAfterFullSync({ ...base, pendingCount: 1, followUpsInARow: quiet.followUpsInARow }).action).toBe("follow-up-sync");
  });
});

describe("pruneCoveredPushes", () => {
  it("removes pushes that were queued before the sync, but keeps ones replaced or added during it", () => {
    const covered1 = { path: "a.md" };
    const covered2 = { path: "b.md" };
    const pending = new Map<string, { path: string }>([
      ["a.md", covered1],
      ["b.md", covered2],
    ]);
    const snapshot = new Map(pending);
    const newerB = { path: "b.md" };
    pending.set("b.md", newerB);
    pending.set("c.md", { path: "c.md" });

    pruneCoveredPushes(pending, snapshot);

    expect([...pending.keys()].sort()).toEqual(["b.md", "c.md"]);
    expect(pending.get("b.md")).toBe(newerB);
  });

  it("keeps covered pushes the caller still needs (keep predicate)", () => {
    const a = { path: "a.md" };
    const b = { path: "b.md" };
    const pending = new Map([
      ["a.md", a],
      ["b.md", b],
    ]);
    pruneCoveredPushes(pending, new Map(pending), (push) => push.path === "b.md");
    expect([...pending.keys()]).toEqual(["b.md"]);
  });
});

describe("decideAfterFullSync -- a queued sync doesn't reset the follow-up count while pushes are pending", () => {
  it("keeps the count (local typing queuing syncs mustn't lift the cap)", () => {
    const r = decideAfterFullSync({ unloading: false, queuedSync: true, reconciled: true, pendingCount: 3, followUpsInARow: 1 });
    expect(r).toEqual({ action: "run-queued-sync", followUpsInARow: 1 });
  });

  it("resets it when nothing is pending", () => {
    const r = decideAfterFullSync({ unloading: false, queuedSync: true, reconciled: true, pendingCount: 0, followUpsInARow: 1 });
    expect(r).toEqual({ action: "run-queued-sync", followUpsInARow: 0 });
  });
});
