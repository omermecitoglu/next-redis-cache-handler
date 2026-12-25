import Redis from "ioredis";

let redisInstance: Redis | undefined;

export function getRedisClient(): Redis {
  if (!redisInstance) {
    redisInstance = new Redis({
      host: process.env.REDIS_HOST,
      port: parseInt(process.env.REDIS_PORT || "6379", 10),
      username: process.env.REDIS_USERNAME,
      password: process.env.REDIS_PASSWORD,
      connectionName: process.title,
    });
    redisInstance.on("connect", () => {
      // console.log("Connected to Redis");
    });
    redisInstance.on("ready", () => {
      // console.log("Redis is ready");
    });
    redisInstance.on("error", error => {
      if (error.message.includes("ECONNREFUSED")) {
        const [_, _errorName, address] = error.message.split(" ");
        console.log(`Redis can't connect (${address})`);
      }
    });
    redisInstance.on("end", () => console.log("Redis connection closed"));
    redisInstance.on("reconnecting", (time: number) => console.log(`Reconnecting in ${time}ms`));
  }
  return redisInstance;
}
