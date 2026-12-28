// What main.ts's syncNow() does with pushed single-file changes once a full sync finishes. Kept
// pure (no plugin state) so the policy can be unit-tested without an Obsidian Plugin instance.
//
// Pushes that arrived during a successful full sync may postdate its Delta, and replaying them one
// by one could act on stale events (e.g. trash a note the user re-created at a pushed-deleted
// path). A follow-up full sync is the safe way to pick them up -- but only a bounded number of
// times back to back: if pushes keep arriving during every follow-up (another device saving
// constantly), chaining full vault syncs would never end. Past the cap the queue is still not
// replayed (the follow-up's Delta may already have reconciled those paths); it is dropped and a
// full sync is deferred instead (main.ts's own deferred timer, scheduleDeferredSync -- not the
// debounce, which local typing keeps re-arming), which bounds the rate while pushes
// arriving in the idle gap are applied live as usual. Only a sync whose Delta never completed
// drains the queue -- it reconciled nothing, so the queued pushes are still the freshest
// information there is.
export const MAX_PUSH_FOLLOW_UP_SYNCS = 1;

export type AfterFullSyncAction = "none" | "run-queued-sync" | "drain" | "follow-up-sync" | "deferred-sync";

export interface AfterFullSyncState {
  unloading: boolean;
  // An explicit syncNow() request was queued while this sync ran.
  queuedSync: boolean;
  // client.sync() returned, so its Delta reconciled every path -- even if some files then failed
  // to transfer (result.failed > 0). False when it threw or syncNow() returned before syncing.
  reconciled: boolean;
  // Pushes still queued after pruneCoveredPushes().
  pendingCount: number;
  // Follow-up syncs already run back to back because of pushes.
  followUpsInARow: number;
}

export function decideAfterFullSync(state: AfterFullSyncState): { action: AfterFullSyncAction; followUpsInARow: number } {
  if (state.unloading) return { action: "none", followUpsInARow: 0 };
  // A queued sync (local typing) doesn't lift the cap while pushes are still pending: otherwise
  // one queued between each follow-up would chain full syncs without end.
  if (state.queuedSync) return { action: "run-queued-sync", followUpsInARow: state.pendingCount > 0 ? state.followUpsInARow : 0 };
  if (!state.reconciled) return { action: "drain", followUpsInARow: 0 };
  if (state.pendingCount === 0) return { action: "none", followUpsInARow: 0 };
  if (state.followUpsInARow < MAX_PUSH_FOLLOW_UP_SYNCS) {
    return { action: "follow-up-sync", followUpsInARow: state.followUpsInARow + 1 };
  }
  // Count kept at the cap: pushes arriving during the deferred sync defer again, rather than
  // restarting the immediate chain.
  return { action: "deferred-sync", followUpsInARow: state.followUpsInARow };
}

// Drops the pushes a successful full sync's Delta already covered: those queued before it started
// (snapshot) and not replaced by a newer push for the same path since -- except those `keep`
// says the sync didn't actually get to apply (e.g. their download failed).
export function pruneCoveredPushes<T>(pending: Map<string, T>, snapshot: Map<string, T>, keep: (push: T) => boolean = () => false): void {
  for (const [path, push] of snapshot) {
    if (pending.get(path) === push && !keep(push)) pending.delete(path);
  }
}
