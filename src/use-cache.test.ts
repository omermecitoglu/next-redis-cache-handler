import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseCacheEntry } from "./types/use-cache";

type StoredItem = {
  value: string,
  ex?: number,
};

const store = new Map<string, StoredItem>();
const setCalls: Array<{ key: string, value: string, mode?: string, ttl?: number }> = [];
const delCalls: string[] = [];

const mockRedis = {
  async get(key: string): Promise<string | null> {
    return store.get(key)?.value ?? null;
  },
  async set(key: string, value: string, mode?: string, ttl?: number): Promise<"OK"> {
    setCalls.push({ key, value, mode, ttl });
    store.set(key, {
      value,
      ex: mode === "EX" ? ttl : undefined,
    });
    return "OK";
  },
  async del(key: string): Promise<number> {
    delCalls.push(key);
    return store.delete(key) ? 1 : 0;
  },
  async mget(...keys: string[]): Promise<Array<string | null>> {
    return keys.map(key => store.get(key)?.value ?? null);
  },
  pipeline() {
    const ops: Array<() => void> = [];
    const pipe = {
      set(key: string, value: string) {
        ops.push(() => {
          setCalls.push({ key, value });
          store.set(key, { value });
        });
        return pipe;
      },
      async exec() {
        for (const op of ops) op();
        return ops.map(() => [null, "OK"]);
      },
    };
    return pipe;
  },
};

vi.mock("./redis", () => ({
  getRedisClient: () => mockRedis,
}));

const { createUseCacheHandler } = await import("./use-cache");

function createStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function makeEntry(overrides: Partial<UseCacheEntry> = {}): UseCacheEntry {
  return {
    value: createStream([new TextEncoder().encode("cached value")]),
    tags: ["products"],
    stale: 60,
    timestamp: Date.now(),
    expire: 120,
    revalidate: 60,
    ...overrides,
  };
}

describe("createUseCacheHandler", () => {
  const originalDevServer = process.env.__NEXT_DEV_SERVER;

  beforeEach(() => {
    store.clear();
    setCalls.length = 0;
    delCalls.length = 0;
    delete process.env.__NEXT_DEV_SERVER;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalDevServer === undefined) {
      delete process.env.__NEXT_DEV_SERVER;
    } else {
      process.env.__NEXT_DEV_SERVER = originalDevServer;
    }
  });

  it("round-trips binary stream chunks and metadata", async () => {
    const handler = createUseCacheHandler();
    const chunkA = new Uint8Array([0, 1, 2, 255, 254]);
    const chunkB = new Uint8Array([128, 64, 32]);
    const entry = makeEntry({
      value: createStream([chunkA, chunkB]),
      tags: ["products", "featured"],
      stale: 30,
      revalidate: 45,
      expire: 300,
    });

    await handler.set("item-1", Promise.resolve(entry));

    const result = await handler.get("item-1", []);
    expect(result).toBeDefined();
    expect(result?.tags).toEqual(["products", "featured"]);
    expect(result?.stale).toBe(30);
    expect(result?.revalidate).toBe(45);
    expect(result?.expire).toBe(300);
    expect(result?.timestamp).toBe(entry.timestamp);
    expect(await readStreamBytes(result!.value)).toEqual(
      new Uint8Array([...chunkA, ...chunkB]),
    );
  });

  it("returns a fresh readable stream on every get()", async () => {
    const handler = createUseCacheHandler();
    await handler.set("key-stream", Promise.resolve(makeEntry()));

    const first = await handler.get("key-stream", []);
    const second = await handler.get("key-stream", []);

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first!.value).not.toBe(second!.value);
    expect(new TextDecoder().decode(await readStreamBytes(first!.value))).toBe("cached value");
    expect(new TextDecoder().decode(await readStreamBytes(second!.value))).toBe("cached value");
  });

  it("makes concurrent get() wait for an in-flight set()", async () => {
    const handler = createUseCacheHandler();
    let resolveEntry!: (entry: UseCacheEntry) => void;
    const pendingEntry = new Promise<UseCacheEntry>(resolve => {
      resolveEntry = resolve;
    });

    const setPromise = handler.set("pending-key", pendingEntry);
    const getPromise = handler.get("pending-key", []);

    resolveEntry(makeEntry({ timestamp: Date.now() }));
    await setPromise;
    const result = await getPromise;

    expect(result).toBeDefined();
    expect(new TextDecoder().decode(await readStreamBytes(result!.value))).toBe("cached value");
  });

  it("immediately expires entries across separate handler instances on updateTags()", async () => {
    const appA = createUseCacheHandler();
    const appB = createUseCacheHandler();
    const createdAt = Date.now();

    await appA.set("shared-key", Promise.resolve(makeEntry({
      tags: ["orders"],
      timestamp: createdAt,
    })));

    // Advance time slightly so updateTags timestamp > entry.timestamp
    vi.advanceTimersByTime(1000);
    const invalidatedAt = Date.now();
    await appA.updateTags(["orders"]);

    expect(await appB.get("shared-key", [])).toBeUndefined();
    expect(await appB.getExpiration(["orders"])).toBe(invalidatedAt);
  });

  it("marks entries stale (revalidate: -1) across instances when updateTags receives durations", async () => {
    const appA = createUseCacheHandler();
    const appB = createUseCacheHandler();
    const createdAt = Date.now();

    await appA.set("swr-key", Promise.resolve(makeEntry({
      tags: ["catalog"],
      timestamp: createdAt,
      revalidate: 60,
      expire: 300,
    })));

    vi.advanceTimersByTime(1000);
    await appA.updateTags(["catalog"], { expire: 60 });

    const entry = await appB.get("swr-key", []);
    expect(entry).toBeDefined();
    expect(entry?.revalidate).toBe(-1);
    // Future expiration should not be reported as already expired
    expect(await appB.getExpiration(["catalog"])).toBe(0);

    // Once the expiration duration passes, the entry is expired
    vi.advanceTimersByTime(61_000);
    expect(await appB.get("swr-key", [])).toBeUndefined();
    expect(await appB.getExpiration(["catalog"])).toBeGreaterThan(createdAt);
  });

  it("checks softTags passed to get()", async () => {
    const appA = createUseCacheHandler();
    const appB = createUseCacheHandler();
    const createdAt = Date.now();

    await appA.set("soft-key", Promise.resolve(makeEntry({
      tags: [],
      timestamp: createdAt,
    })));

    vi.advanceTimersByTime(500);
    await appA.updateTags(["_N_T_/dashboard/layout"]);

    expect(await appB.get("soft-key", ["_N_T_/dashboard/layout"])).toBeUndefined();
  });

  it("skips expire: 0 entries in production and keeps them in dev", async () => {
    const handler = createUseCacheHandler();
    await handler.set("dyn-prod", Promise.resolve(makeEntry({ expire: 0 })));
    expect(setCalls).toHaveLength(0);
    expect(await handler.get("dyn-prod", [])).toBeUndefined();

    process.env.__NEXT_DEV_SERVER = "1";
    await handler.set("dyn-dev", Promise.resolve(makeEntry({ expire: 0 })));
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.mode).toBe("EX");
    expect(setCalls[0]?.ttl).toBe(300);
    expect(await handler.get("dyn-dev", [])).toBeDefined();
  });

  it("deletes key when expire < 0", async () => {
    const handler = createUseCacheHandler();
    await handler.set("evict-key", Promise.resolve(makeEntry()));
    await handler.set("evict-key", Promise.resolve(makeEntry({ expire: -1 })));

    expect(delCalls).toContain("use-cache:key:evict-key");
    expect(await handler.get("evict-key", [])).toBeUndefined();
  });

  it("stores expire: Infinity without EX TTL", async () => {
    const handler = createUseCacheHandler();
    await handler.set("forever-key", Promise.resolve(makeEntry({ expire: Infinity })));

    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.mode).toBeUndefined();
    expect(setCalls[0]?.ttl).toBeUndefined();
    expect(await handler.get("forever-key", [])).toBeDefined();
  });

  it("returns undefined for expired entries and malformed JSON", async () => {
    const handler = createUseCacheHandler();
    await handler.set("ttl-key", Promise.resolve(makeEntry({ expire: 10 })));

    vi.advanceTimersByTime(11_000);
    expect(await handler.get("ttl-key", [])).toBeUndefined();

    store.set("use-cache:key:bad-json", { value: "{not json" });
    expect(await handler.get("bad-json", [])).toBeUndefined();
  });

  it("handles empty tag lists and refreshTags()", async () => {
    const handler = createUseCacheHandler();
    expect(await handler.getExpiration([])).toBe(0);
    await handler.updateTags([]);
    expect(setCalls).toHaveLength(0);
    await expect(handler.refreshTags()).resolves.toBeUndefined();
  });
});
