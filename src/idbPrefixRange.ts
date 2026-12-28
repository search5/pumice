// Every IndexedDB string key that starts with `prefix`: from prefix up to (not including) the first
// string after all of them -- an upper bound of prefix + "\uffff" would miss keys continuing past a
// \uffff character. A prefix ending in \uffff carries over to the code unit before it; one that's
// all \uffff has no upper bound. Null for "" (no caller means "every key").
export function prefixRange(prefix: string): IDBKeyRange | null {
  if (prefix === "") return null;
  let end = prefix.length;
  while (end > 0 && prefix.charCodeAt(end - 1) === 0xffff) end--;
  if (end === 0) return IDBKeyRange.lowerBound(prefix);
  const upper = prefix.slice(0, end - 1) + String.fromCharCode(prefix.charCodeAt(end - 1) + 1);
  return IDBKeyRange.bound(prefix, upper, false, true);
}
