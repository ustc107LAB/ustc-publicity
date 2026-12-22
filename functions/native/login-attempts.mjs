// Isolate-local buckets keep failed logins from dirtying the workspace SQLite
// snapshot (a durable map here committed a full database snapshot per wrong
// password). hitLimit sweeps 60s-expired entries; the hard cap also bounds bursts
// of random usernames within one window so a warm isolate cannot run out of memory.
const MAX_BUCKETS = 4096;
const buckets = new Map();

export function sharedLoginAttempts() {
  return {
    get: (key) => buckets.get(key),
    delete: (key) => buckets.delete(key),
    [Symbol.iterator]: () => buckets[Symbol.iterator](),
    set(key, value) {
      buckets.delete(key);
      buckets.set(key, value);
      while (buckets.size > MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
      return this;
    },
  };
}
