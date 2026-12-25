import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type EventHandler = (...args: unknown[]) => void;

const constructorCalls: Array<Record<string, unknown>> = [];
const listeners = new Map<string, EventHandler>();

const mockRedisInstance = {
  on: vi.fn((event: string, handler: EventHandler) => {
    listeners.set(event, handler);
    return mockRedisInstance;
  }),
};

vi.mock("ioredis", () => {
  return {
    default: vi.fn(function MockRedis(options: Record<string, unknown>) {
      constructorCalls.push(options);
      return mockRedisInstance;
    }),
  };
});

describe("getRedisClient", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    constructorCalls.length = 0;
    listeners.clear();
    mockRedisInstance.on.mockClear();
    delete process.env.REDIS_HOST;
    delete process.env.REDIS_PORT;
    delete process.env.REDIS_USERNAME;
    delete process.env.REDIS_PASSWORD;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("creates a singleton client with env vars and default port 6379", async () => {
    process.env.REDIS_HOST = "redis.internal";
    process.env.REDIS_USERNAME = "cache-user";
    process.env.REDIS_PASSWORD = "secret";

    const { getRedisClient } = await import("./redis");
    const first = getRedisClient();
    const second = getRedisClient();

    expect(first).toBe(second);
    expect(constructorCalls).toHaveLength(1);
    expect(constructorCalls[0]).toEqual({
      host: "redis.internal",
      port: 6379,
      username: "cache-user",
      password: "secret",
      connectionName: process.title,
    });
  });

  it("parses custom REDIS_PORT as an integer", async () => {
    process.env.REDIS_PORT = "6380";

    const { getRedisClient } = await import("./redis");
    getRedisClient();

    expect(constructorCalls[0]?.port).toBe(6380);
  });

  it("logs connection errors and lifecycle events", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { getRedisClient } = await import("./redis");
    getRedisClient();

    listeners.get("error")?.(new Error("connect ECONNREFUSED 127.0.0.1:6379"));
    expect(logSpy).toHaveBeenCalledWith("Redis can't connect (127.0.0.1:6379)");

    logSpy.mockClear();
    listeners.get("error")?.(new Error("some other error"));
    expect(logSpy).not.toHaveBeenCalled();

    listeners.get("end")?.();
    expect(logSpy).toHaveBeenCalledWith("Redis connection closed");

    listeners.get("reconnecting")?.(250);
    expect(logSpy).toHaveBeenCalledWith("Reconnecting in 250ms");
  });
});
