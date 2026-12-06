import { Redis } from "@upstash/redis";
import { BotError, ERROR_CODES, withTimeout } from "../../errors/bot-error.js";

const REDIS_TIMEOUT_MS = 8000;

export const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

/**
 * Runs a Redis command with timeout and maps failures to a clear BotError.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function runRedisOp(operation) {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    throw new BotError(
      ERROR_CODES.REDIS_UNAVAILABLE,
      "⚠️ Temporary session storage is currently unavailable. Please try again later.",
      { logMessage: "Redis credentials (UPSTASH_REDIS_REST_URL/TOKEN) are not configured" }
    );
  }

  try {
    return await withTimeout(operation(), REDIS_TIMEOUT_MS, () => {
      return new BotError(
        ERROR_CODES.REDIS_UNAVAILABLE,
        "⚠️ Temporary session storage is not responding. Please try again later.",
        { logMessage: `Redis operation timed out after ${REDIS_TIMEOUT_MS}ms` }
      );
    });
  } catch (error) {
    if (error instanceof BotError) {
      throw error;
    }
    throw new BotError(
      ERROR_CODES.REDIS_UNAVAILABLE,
      "⚠️ Temporary session storage is currently unavailable. Please try again later.",
      {
        cause: error,
        logMessage: `Redis error: ${error?.message || String(error)}`,
      }
    );
  }
}

export async function redisGet(key) {
  return await runRedisOp(() => redis.get(key));
}

export async function redisSet(key, value, options) {
  return await runRedisOp(() => redis.set(key, value, options));
}

export async function redisDel(key) {
  return await runRedisOp(() => redis.del(key));
}
