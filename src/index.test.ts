import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheContext } from "./types/context";
import type { CacheStructure } from "./types/structure";

const kvStore = new Map<string, string>();
const setStore = new Map<string, Set<string>>();

const mockRedis = {
  get: vi.fn(async (key: string) => kvStore.get(key) ?? null),
  set: vi.fn(async (key: string, value: string) => {
    kvStore.set(key, value);
    return "OK";
  }),
  sadd: vi.fn(async (key: string, member: string) => {
    let members = setStore.get(key);
    if (!members) {
      members = new Set();
      setStore.set(key, members);
    }
    members.add(member);
    return 1;
  }),
  smembers: vi.fn(async (key: string) => Array.from(setStore.get(key) ?? [])),
  del: vi.fn(async (key: string) => {
    const deletedKv = kvStore.delete(key);
    const deletedSet = setStore.delete(key);
    return deletedKv || deletedSet ? 1 : 0;
  }),
};

vi.mock("./redis", () => ({
  getRedisClient: () => mockRedis,
}));

function makeValue(kind: CacheStructure["value"]["kind"], body = "hello"): CacheStructure["value"] {
  return {
    kind,
    data: {
      body,
      status: 200,
      headers: { "content-type": "text/plain" },
    },
  };
}

describe("CacheHandler", () => {
  beforeEach(async () => {
    vi.resetModules();
    kvStore.clear();
    setStore.clear();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function createHandler(options: unknown = {}) {
    const { default: CacheHandler } = await import("./index");
    return new CacheHandler(options);
  }

  it("stores constructor options", async () => {
    const opts = { maxMemoryCacheSize: 1024 };
    const handler = await createHandler(opts);
    expect(handler.options).toBe(opts);
  });

  it("stores and retrieves FETCH entries in Redis with tags", async () => {
    const handler = await createHandler();
    const ctx: CacheContext = {
      revalidate: true,
      fetchCache: true,
      fetchUrl: "https://example.com/api",
      fetchIdx: 0,
      tags: ["users", "profile"],
    };

    await handler.set("fetch-1", makeValue("FETCH", "user-data"), ctx);

    expect(mockRedis.set).toHaveBeenCalledTimes(1);
    expect(mockRedis.sadd).toHaveBeenCalledWith("tag:users", "fetch-1");
    expect(mockRedis.sadd).toHaveBeenCalledWith("tag:profile", "fetch-1");

    const result = await handler.get("fetch-1");
    expect(result).toEqual({
      value: makeValue("FETCH", "user-data"),
      lastModified: Date.now(),
      tags: ["users", "profile"],
    });
  });

  it("stores non-FETCH entries in memory without writing to Redis", async () => {
    const handler = await createHandler();
    const ctx: CacheContext = {
      revalidate: false,
      isRoutePPREnabled: false,
      isFallback: false,
    };

    await handler.set("page-1", makeValue("APP_PAGE", "<html>page</html>"), ctx);

    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockRedis.sadd).not.toHaveBeenCalled();

    const result = await handler.get("page-1");
    expect(result).toEqual({
      value: makeValue("APP_PAGE", "<html>page</html>"),
      lastModified: Date.now(),
    });
    expect(mockRedis.get).not.toHaveBeenCalled();
  });

  it("returns undefined when entry is missing or Redis fails or JSON is invalid", async () => {
    const handler = await createHandler();

    expect(await handler.get("missing")).toBeUndefined();

    kvStore.set("key:bad", "{not-json");
    expect(await handler.get("bad")).toBeUndefined();

    mockRedis.get.mockRejectedValueOnce(new Error("Redis down"));
    expect(await handler.get("err")).toBeUndefined();
  });

  it("swallows Redis errors during set()", async () => {
    const handler = await createHandler();
    mockRedis.set.mockRejectedValueOnce(new Error("Redis write failed"));

    await expect(handler.set("fetch-err", makeValue("FETCH"), {
      revalidate: false,
      fetchCache: true,
      fetchUrl: "https://example.com",
      fetchIdx: 0,
      tags: ["t"],
    })).resolves.toBeUndefined();
  });

  it("revalidates a single tag and an array of tags", async () => {
    const handler = await createHandler();

    await handler.set("k1", makeValue("FETCH", "1"), {
      revalidate: false,
      fetchCache: true,
      fetchUrl: "https://example.com/1",
      fetchIdx: 0,
      tags: ["alpha"],
    });
    await handler.set("k2", makeValue("FETCH", "2"), {
      revalidate: false,
      fetchCache: true,
      fetchUrl: "https://example.com/2",
      fetchIdx: 1,
      tags: ["beta"],
    });
    await handler.set("k3", makeValue("FETCH", "3"), {
      revalidate: false,
      fetchCache: true,
      fetchUrl: "https://example.com/3",
      fetchIdx: 2,
      tags: ["gamma"],
    });

    await handler.revalidateTag("alpha");
    expect(await handler.get("k1")).toBeUndefined();
    expect(await handler.get("k2")).toBeDefined();
    expect(setStore.has("tag:alpha")).toBe(false);

    await handler.revalidateTag(["beta", "gamma"]);
    expect(await handler.get("k2")).toBeUndefined();
    expect(await handler.get("k3")).toBeUndefined();
    expect(setStore.has("tag:beta")).toBe(false);
    expect(setStore.has("tag:gamma")).toBe(false);
  });

  it("swallows Redis errors during revalidateTag()", async () => {
    const handler = await createHandler();
    mockRedis.smembers.mockRejectedValueOnce(new Error("Redis down"));

    await expect(handler.revalidateTag("alpha")).resolves.toBeUndefined();
  });
});
