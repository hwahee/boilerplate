/**
 * Storage keys: `{folder}/{name}`, where the folder is the upload's purpose
 * (`attachments`, …) and the name is the file's id. Keys are made by the file
 * service, never taken from a request; drivers that turn keys into paths
 * check them here too, so nothing else ever reaches a disk.
 *
 * Uploads from before folders were stored under a bare `{name}`, and their
 * `storage_ref` still says so — those keys stay valid.
 *
 * A folder is at least three characters, so it never clashes with the
 * two-character shard directories the `local` and `sftp` drivers make.
 */
const STORAGE_KEY = /^(?:([a-z0-9-]{3,64})\/)?([a-z0-9-]{8,64})$/;

export interface StorageKey {
  /** `null` for a key from before folders. */
  folder: string | null;
  name: string;
}

/** The parts of a key, or `null` for anything that is not one. */
export function parseStorageKey(key: string): StorageKey | null {
  const match = STORAGE_KEY.exec(key);
  if (!match?.[2]) return null;
  return { folder: match[1] ?? null, name: match[2] };
}

/**
 * Where a key lives under a directory: `{folder}/{first two chars}/{name}`
 * (`{first two chars}/{name}` without a folder). Spreading files over
 * shards keeps any one directory from growing without bound.
 */
export function shardedPath(key: StorageKey): string[] {
  return [...(key.folder ? [key.folder] : []), key.name.slice(0, 2), key.name];
}
