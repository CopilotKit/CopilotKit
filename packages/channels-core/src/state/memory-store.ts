import { randomUUID } from "node:crypto";
import type { StateStore } from "./state-store.js";

const DEFAULT_LOCK_TTL_MS = 30_000;

type Expiring<V> = { value: V; expiresAt?: number };
const live = <V>(e: Expiring<V> | undefined): e is Expiring<V> =>
  !!e && (e.expiresAt === undefined || Date.now() <= e.expiresAt);

/**
 * Expiry timestamp for a TTL. A TTL of 0 must already be expired at write
 * time, but `live` accepts `expiresAt` equality, so step 1ms into the past.
 * Positive TTLs keep the existing boundary behavior.
 */
const expiryFor = (ttlMs: number): number =>
  ttlMs === 0 ? Date.now() - 1 : Date.now() + ttlMs;

/** Writes between sweeps of expired entries out of the in-memory maps. */
const SWEEP_EVERY_WRITES = 256;

/** Drop every expired entry from `map` (entries without a TTL are kept). */
function sweepExpired<V>(map: Map<string, Expiring<V>>): void {
  for (const [key, entry] of map) {
    if (!live(entry)) map.delete(key);
  }
}

/**
 * In-process {@link StateStore}. Entries written with a TTL expire: they are
 * dropped when read after their expiry, and every
 * {@link SWEEP_EVERY_WRITES} writes a sweep drops the expired ones nobody read,
 * so short-lived keys do not accumulate. Entries without a TTL are kept.
 */
export class MemoryStore implements StateStore {
  private kvMap = new Map<string, Expiring<unknown>>();
  private dedupMap = new Map<string, Expiring<number>>();
  private writesSinceSweep = 0;
  private lists = new Map<string, Expiring<unknown[]>>();
  private locks = new Map<string, { token: string; expiresAt?: number }>();
  private queues = new Map<string, unknown[]>();

  kv = {
    get: async <T>(key: string): Promise<T | undefined> => {
      const e = this.kvMap.get(key);
      if (!live(e)) {
        this.kvMap.delete(key);
        return undefined;
      }
      return e.value as T;
    },
    set: async <T>(key: string, value: T, ttlMs?: number): Promise<void> => {
      if (++this.writesSinceSweep >= SWEEP_EVERY_WRITES) {
        this.writesSinceSweep = 0;
        sweepExpired(this.kvMap);
        sweepExpired(this.dedupMap);
      }
      this.kvMap.set(key, {
        value,
        // `!== undefined` (not truthiness) so an explicit ttlMs of 0
        // expires immediately instead of being kept forever.
        expiresAt: ttlMs !== undefined ? expiryFor(ttlMs) : undefined,
      });
    },
    delete: async (key: string): Promise<void> => {
      this.kvMap.delete(key);
    },
    consume: async <T>(key: string): Promise<T | undefined> => {
      const e = this.kvMap.get(key);
      if (!live(e)) {
        this.kvMap.delete(key);
        return undefined;
      }
      this.kvMap.delete(key);
      return e.value as T;
    },
  };

  list = {
    append: async <T>(
      key: string,
      value: T,
      opts?: { maxLen?: number; ttlMs?: number },
    ): Promise<number> => {
      const e = this.lists.get(key);
      const arr = live(e) ? (e!.value as T[]) : [];
      arr.push(value);
      if (opts?.maxLen && arr.length > opts.maxLen)
        arr.splice(0, arr.length - opts.maxLen);
      this.lists.set(key, {
        value: arr,
        // Keep the prior expiry only while the prior list is still live;
        // copying an expired timestamp would delete the new value on read.
        expiresAt:
          opts?.ttlMs !== undefined
            ? expiryFor(opts.ttlMs)
            : live(e)
              ? e.expiresAt
              : undefined,
      });
      return arr.length;
    },
    range: async <T>(key: string, start = 0, stop?: number): Promise<T[]> => {
      const e = this.lists.get(key);
      if (!live(e)) {
        this.lists.delete(key);
        return [];
      }
      const arr = e!.value as T[];
      return arr.slice(start, stop === undefined ? undefined : stop + 1);
    },
    trim: async (key: string, maxLen: number): Promise<void> => {
      const e = this.lists.get(key);
      if (!live(e)) return;
      const arr = e!.value;
      if (arr.length > maxLen) arr.splice(0, arr.length - maxLen);
    },
    delete: async (key: string): Promise<void> => {
      this.lists.delete(key);
    },
  };

  lock = {
    acquire: async (
      key: string,
      opts?: { ttlMs?: number },
    ): Promise<{ token: string } | null> => {
      const cur = this.locks.get(key);
      if (cur && (cur.expiresAt === undefined || Date.now() <= cur.expiresAt))
        return null;
      const token = randomUUID();
      this.locks.set(key, {
        token,
        expiresAt: Date.now() + (opts?.ttlMs ?? DEFAULT_LOCK_TTL_MS),
      });
      return { token };
    },
    release: async (key: string, token: string): Promise<void> => {
      const cur = this.locks.get(key);
      if (cur?.token === token) this.locks.delete(key);
    },
  };

  dedup = {
    seen: async (key: string, ttlMs: number): Promise<boolean> => {
      const e = this.dedupMap.get(key);
      if (live(e)) return true;
      this.dedupMap.set(key, { value: 1, expiresAt: Date.now() + ttlMs });
      return false;
    },
    forget: async (key: string): Promise<void> => {
      this.dedupMap.delete(key);
    },
  };

  queue = {
    enqueue: async <T>(
      key: string,
      value: T,
      opts?: { maxSize?: number; onFull?: "drop-oldest" | "drop-newest" },
    ): Promise<number> => {
      const arr = this.queues.get(key) ?? [];
      if (opts?.maxSize && arr.length >= opts.maxSize) {
        if ((opts.onFull ?? "drop-oldest") === "drop-newest") {
          this.queues.set(key, arr);
          return arr.length;
        }
        arr.shift();
      }
      arr.push(value);
      this.queues.set(key, arr);
      return arr.length;
    },
    dequeue: async <T>(key: string): Promise<T | undefined> => {
      const arr = this.queues.get(key);
      return arr && arr.length ? (arr.shift() as T) : undefined;
    },
    depth: async (key: string): Promise<number> =>
      this.queues.get(key)?.length ?? 0,
  };
}
