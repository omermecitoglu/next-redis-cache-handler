import { getRedisClient } from "./redis";
import type { CacheContext } from "./types/context";
import type { CacheStructure } from "./types/structure";

const cacheMap = new Map<string, CacheStructure>();

export default class CacheHandler {
  options: unknown;

  constructor(options: unknown) {
    this.options = options;
  }

  async get(key: string) {
    try {
      if (cacheMap.get(key)) {
        return cacheMap.get(key);
      }
      const redis = getRedisClient();
      const cache = await redis.get(`key:${key}`);
      if (cache) {
        return JSON.parse(cache) as CacheStructure;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async set(key: string, cache: CacheStructure["value"], ctx: CacheContext) {
    const cacheBody: CacheStructure = {
      value: cache,
      lastModified: Date.now(),
    };
    if ("tags" in ctx) {
      cacheBody.tags = ctx.tags;
    }
    if (cache.kind === "FETCH") {
      try {
        const redis = getRedisClient();
        await redis.set(`key:${key}`, JSON.stringify(cacheBody));
        if ("tags" in ctx) {
          for (const tag of ctx.tags) {
            await redis.sadd(`tag:${tag}`, key);
          }
        }
      } catch {
        // do nothing
      }
    } else {
      cacheMap.set(key, cacheBody);
    }
  }

  async revalidateTag(tags: string[] | string) {
    try {
      const redis = getRedisClient();
      tags = [tags].flat();
      for (const tag of tags) {
        const keys = await redis.smembers(`tag:${tag}`);
        for (const key of keys) {
          await redis.del(`key:${key}`);
        }
        await redis.del(`tag:${tag}`);
      }
    } catch {
      // do nothing
    }
  }

  // If you want to have temporary in memory cache for a single request that is reset
  // before the next request you can leverage this method
  // public resetRequestCache() {}
}
