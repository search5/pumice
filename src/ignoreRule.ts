// The ignore rule (shared with main.ts, which never tombstones an ignored path): the user's ignore
// list, bookmarks.json while bookmark sync is off, and this plugin's own data.json (per-device
// state -- the synced change cursor, pending tombstones: another device adopting it would delete
// files it never saw; always ignored, whatever the ignore list says).
export function isIgnoredPath(
  filePath: string,
  settings: { ignorePatterns: string; syncBookmarks: boolean; ownDataPath?: string },
  configDir: string
): boolean {
  const normalizedPath = filePath.replace(/\\/g, "/");
  if (settings.ownDataPath && normalizedPath === settings.ownDataPath) return true;
  if (!settings.syncBookmarks && normalizedPath === `${configDir}/bookmarks.json`) return true;
  for (const line of settings.ignorePatterns.split("\n")) {
    const pattern = line.trim();
    if (pattern.length > 0 && (normalizedPath === pattern || normalizedPath.startsWith(pattern + "/"))) return true;
  }
  return false;
}
