import { getRedisClient } from "./redis";
import type {
  SerializedUseCacheEntry,
  TagManifestEntry,
  Timestamp,
  UseCacheEntry,
  UseCacheHandler,
} from "./types/use-cache";

const KEY_PREFIX = "use-cache:key:";
const TAG_PREFIX = "use-cache:tag:";
const MIN_DEV_EXPIRE_SECONDS = 300;

async function streamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks);
}

function bufferToStream(buffer: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(buffer));
      controller.close();
    },
  });
}

function parseTagManifest(raw: string | null | undefined): TagManifestEntry | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as TagManifestEntry;
  } catch {
    return undefined;
  }
}

export function createUseCacheHandler(): UseCacheHandler {
  const pendingSets = new Map<string, Promise<void>>();

  return {
    async get(cacheKey: string, softTags: string[]): Promise<undefined | UseCacheEntry> {
      const pendingPromise = pendingSets.get(cacheKey);
      if (pendingPromise) {
        await pendingPromise;
      }

      try {
        const redis = getRedisClient();
        const raw = await redis.get(`${KEY_PREFIX}${cacheKey}`);
        if (!raw) {
          return undefined;
        }

        const entry = JSON.parse(raw) as SerializedUseCacheEntry;

        if (entry.expire < 0) {
          return undefined;
        }

        const now = Date.now();
        const maxAgeSeconds = process.env.__NEXT_DEV_SERVER
          ? Math.max(entry.expire, MIN_DEV_EXPIRE_SECONDS)
          : entry.expire;

        if (Number.isFinite(maxAgeSeconds) && now > entry.timestamp + maxAgeSeconds * 1000) {
          return undefined;
        }

        let revalidate = entry.revalidate;
        const allTags = Array.from(new Set([...entry.tags, ...softTags]));

        if (allTags.length > 0) {
          const rawTags = await redis.mget(...allTags.map(tag => `${TAG_PREFIX}${tag}`));
          for (const rawTag of rawTags) {
            const tagEntry = parseTagManifest(rawTag);
            if (!tagEntry) continue;

            if (
              typeof tagEntry.expired === "number" &&
              tagEntry.expired <= now &&
              tagEntry.expired > entry.timestamp
            ) {
              return undefined;
            }

            if (typeof tagEntry.stale === "number" && tagEntry.stale > entry.timestamp) {
              revalidate = -1;
            }
          }
        }

        const buffer = Buffer.from(entry.value, "base64");

        return {
          value: bufferToStream(buffer),
          tags: entry.tags,
          stale: entry.stale,
          timestamp: entry.timestamp,
          expire: entry.expire,
          revalidate,
        };
      } catch {
        return undefined;
      }
    },

    async set(cacheKey: string, pendingEntry: Promise<UseCacheEntry>): Promise<void> {
      let resolvePending: () => void = () => {};
      const pendingPromise = new Promise<void>(resolve => {
        resolvePending = resolve;
      });
      pendingSets.set(cacheKey, pendingPromise);

      try {
        const entry = await pendingEntry;
        const redis = getRedisClient();
        const redisKey = `${KEY_PREFIX}${cacheKey}`;

        // A negative expire is an eviction sentinel used by Next.js dev tiered cache.
        if (entry.expire < 0) {
          await redis.del(redisKey);
          return;
        }

        // In production, expire: 0 entries are dynamic and never served back.
        if (!process.env.__NEXT_DEV_SERVER && entry.expire === 0) {
          return;
        }

        const buffer = await streamToBuffer(entry.value);
        const serialized: SerializedUseCacheEntry = {
          value: buffer.toString("base64"),
          tags: entry.tags,
          stale: entry.stale,
          timestamp: entry.timestamp,
          expire: entry.expire,
          revalidate: entry.revalidate,
        };
        const payload = JSON.stringify(serialized);

        const ttlSeconds = process.env.__NEXT_DEV_SERVER
          ? Math.ceil(Math.max(entry.expire, MIN_DEV_EXPIRE_SECONDS))
          : Math.ceil(entry.expire);

        if (Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
          await redis.set(redisKey, payload, "EX", ttlSeconds);
        } else {
          await redis.set(redisKey, payload);
        }
      } catch {
        // do nothing
      } finally {
        resolvePending();
        pendingSets.delete(cacheKey);
      }
    },

    async refreshTags(): Promise<void> {
      // Tag lookups always read directly from Redis so all instances share state.
    },

    async getExpiration(tags: string[]): Promise<Timestamp> {
      if (tags.length === 0) {
        return 0;
      }

      try {
        const redis = getRedisClient();
        const now = Date.now();
        const rawTags = await redis.mget(...tags.map(tag => `${TAG_PREFIX}${tag}`));
        let maxExpiration = 0;

        for (const rawTag of rawTags) {
          const tagEntry = parseTagManifest(rawTag);
          if (
            tagEntry &&
            typeof tagEntry.expired === "number" &&
            tagEntry.expired <= now &&
            tagEntry.expired > maxExpiration
          ) {
            maxExpiration = tagEntry.expired;
          }
        }

        return maxExpiration;
      } catch {
        return 0;
      }
    },

    async updateTags(tags: string[], durations?: { expire?: number }): Promise<void> {
      if (tags.length === 0) {
        return;
      }

      try {
        const redis = getRedisClient();
        const now = Date.now();
        const uniqueTags = Array.from(new Set(tags));
        const rawTags = await redis.mget(...uniqueTags.map(tag => `${TAG_PREFIX}${tag}`));
        const pipeline = redis.pipeline();

        for (let i = 0; i < uniqueTags.length; i++) {
          const tag = uniqueTags[i];
          if (!tag) continue;
          const existing = parseTagManifest(rawTags[i]) ?? {};
          const updated: TagManifestEntry = { ...existing };

          if (durations) {
            updated.stale = now;
            if (durations.expire !== undefined) {
              updated.expired = now + durations.expire * 1000;
            }
          } else {
            updated.expired = now;
          }

          pipeline.set(`${TAG_PREFIX}${tag}`, JSON.stringify(updated));
        }

        await pipeline.exec();
      } catch {
        // do nothing
      }
    },
  };
}

const useCacheHandler = createUseCacheHandler();

export default useCacheHandler;
