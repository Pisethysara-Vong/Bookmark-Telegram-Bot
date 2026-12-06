import { Prisma } from "@prisma/client";

export const ERROR_CODES = {
  MODEL_UNAVAILABLE: "MODEL_UNAVAILABLE",
  MODEL_TIMEOUT: "MODEL_TIMEOUT",
  MODEL_RATE_LIMITED: "MODEL_RATE_LIMITED",
  MODEL_AUTH_ERROR: "MODEL_AUTH_ERROR",
  PARSER_INVALID_RESPONSE: "PARSER_INVALID_RESPONSE",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  DATABASE_UNAVAILABLE: "DATABASE_UNAVAILABLE",
  DATABASE_ERROR: "DATABASE_ERROR",
  REDIS_UNAVAILABLE: "REDIS_UNAVAILABLE",
  INPUT_ERROR: "INPUT_ERROR",
  TELEGRAM_ERROR: "TELEGRAM_ERROR",
  INTERNAL_ERROR: "INTERNAL_ERROR",
};

const DB_CONNECTION_ERROR_CODES = new Set([
  "P1000", // Authentication failed against database server
  "P1001", // Can't reach database server
  "P1002", // Database server timed out
  "P1003", // Database does not exist
  "P1008", // Operations timed out
  "P1009", // Database already exists
  "P1010", // User was denied access on the database
  "P1011", // Error opening a TLS connection
  "P1017", // Server has closed the connection
  "P2024", // Timed out fetching a new connection from the connection pool
]);

/**
 * Application error carrying a safe, user-facing message.
 */
export class BotError extends Error {
  /**
   * @param {string} code - One of ERROR_CODES
   * @param {string} userMessage - Friendly message to send to the Telegram user
   * @param {{ cause?: unknown, isModelError?: boolean, logMessage?: string }} [options]
   */
  constructor(code, userMessage, options = {}) {
    super(options.logMessage || userMessage);
    this.name = "BotError";
    this.code = code;
    this.userMessage = userMessage;
    this.isModelError = Boolean(options.isModelError);
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/**
 * Races a promise against a timeout, clearing the timer when settled.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {() => Error} onTimeout
 * @returns {Promise<T>}
 */
export async function withTimeout(promise, ms, onTimeout) {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      reject(onTimeout());
    }, ms);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timerId);
  }
}

/**
 * Checks whether an error indicates the PostgreSQL database is unreachable or not responding.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isDatabaseConnectionError(error) {
  if (!error || typeof error !== "object") {
    return false;
  }

  if (error instanceof BotError) {
    return error.code === ERROR_CODES.DATABASE_UNAVAILABLE;
  }

  if (
    error instanceof Prisma.PrismaClientInitializationError ||
    error instanceof Prisma.PrismaClientUnknownRequestError ||
    error instanceof Prisma.PrismaClientRustPanicError
  ) {
    return true;
  }

  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    DB_CONNECTION_ERROR_CODES.has(error.code)
  ) {
    return true;
  }

  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return (
    message.includes("can't reach database server") ||
    message.includes("connection refused") ||
    message.includes("timed out") ||
    message.includes("econnrefused") ||
    message.includes("etimedout") ||
    message.includes("enotfound")
  );
}

/**
 * Maps a raw Prisma / PostgreSQL error into a BotError.
 *
 * @param {unknown} error
 * @returns {BotError}
 */
export function classifyDatabaseError(error) {
  if (error instanceof BotError) {
    return error;
  }

  if (isDatabaseConnectionError(error)) {
    return new BotError(
      ERROR_CODES.DATABASE_UNAVAILABLE,
      "⚠️ The database is currently unavailable or not responding. Please try again later.",
      {
        cause: error,
        logMessage: `Database unavailable: ${error?.message || String(error)}`,
      }
    );
  }

  return new BotError(
    ERROR_CODES.DATABASE_ERROR,
    "⚠️ A database error occurred while processing your request. Please try again later.",
    {
      cause: error,
      logMessage: `Database error: ${error?.message || String(error)}`,
    }
  );
}

/**
 * Formats any error into a user-facing Telegram message prefixed with ⚠️.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function getUserErrorMessage(error) {
  if (error instanceof BotError) {
    return error.userMessage.startsWith("⚠️")
      ? error.userMessage
      : `⚠️ ${error.userMessage}`;
  }

  if (error && typeof error === "object" && error.isModelError && error.message) {
    return error.message.startsWith("⚠️") ? error.message : `⚠️ ${error.message}`;
  }

  if (isDatabaseConnectionError(error)) {
    return "⚠️ The database is currently unavailable or not responding. Please try again later.";
  }

  if (
    error instanceof Prisma.PrismaClientKnownRequestError ||
    error instanceof Prisma.PrismaClientValidationError
  ) {
    return "⚠️ A database error occurred while processing your request. Please try again later.";
  }

  return "⚠️ Something went wrong while processing your request. Please try again later.";
}

