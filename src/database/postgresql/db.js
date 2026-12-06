import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import {
  BotError,
  ERROR_CODES,
  classifyDatabaseError,
  withTimeout,
} from "../../errors/bot-error.js";

const DB_TIMEOUT_MS = 15000;

/**
 * Executes a Prisma database operation with a timeout and standardized error classification.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function runDbQuery(operation) {
  try {
    return await withTimeout(operation(), DB_TIMEOUT_MS, () => {
      return new BotError(
        ERROR_CODES.DATABASE_UNAVAILABLE,
        "⚠️ The database is currently unavailable or not responding. Please try again later.",
        { logMessage: `Database query timed out after ${DB_TIMEOUT_MS}ms` }
      );
    });
  } catch (error) {
    throw classifyDatabaseError(error);
  }
}

/**
 * Create or update a user record when they start the bot via /start.
 *
 * @param {number|string|bigint} userId
 * @param {string|null} [firstName]
 * @param {string|null} [username]
 * @returns {Promise<object>}
 */
export async function createUser(userId, firstName = null, username = null) {
  const id = BigInt(userId);
  return await runDbQuery(() =>
    prisma.user.upsert({
      where: { id },
      update: {
        firstName: firstName || null,
        username: username || null,
      },
      create: {
        id,
        firstName: firstName || null,
        username: username || null,
      },
    })
  );
}


/**
 * Read all stories for a specific user from Supabase via Prisma.
 * @param {number|string|bigint} userId
 * @returns {Promise<Array<{id: number, name: string, chapter: number}>>}
 */
export async function getAllStories(userId) {
  return await runDbQuery(() =>
    prisma.story.findMany({
      where: { userId: BigInt(userId) },
      orderBy: { name: "asc" },
    })
  );
}

/**
 * Find a story by name for a specific user (case-insensitive in PostgreSQL).
 * @param {number|string|bigint} userId
 * @param {string} name
 * @returns {Promise<{id: number, name: string, chapter: number} | null>}
 */
export async function findStory(userId, name) {
  return await runDbQuery(() =>
    prisma.story.findFirst({
      where: {
        userId: BigInt(userId),
        name: {
          contains: name,
          mode: "insensitive",
        },
      },
    })
  );
}

/**
 * Add a new story for a user. Returns false if a story with that name already exists for the user.
 * @param {number|string|bigint} userId
 * @param {string} name
 * @param {number} chapter
 * @returns {Promise<boolean>}
 */
export async function addStory(userId, name, chapter) {
  const id = BigInt(userId);
  const existing = await findStory(id, name);
  if (existing) return false;

  try {
    await runDbQuery(() =>
      prisma.story.create({
        data: {
          name,
          chapter,
          user: {
            connectOrCreate: {
              where: { id },
              create: { id },
            },
          },
        },
      })
    );
    return true;
  } catch (error) {
    // Handle concurrent duplicate creation gracefully
    if (
      error?.cause instanceof Prisma.PrismaClientKnownRequestError &&
      error.cause.code === "P2002"
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Update an existing story's chapter for a user. Returns false if not found.
 * @param {number|string|bigint} userId
 * @param {string} name
 * @param {number} chapter
 * @returns {Promise<boolean>}
 */
export async function updateStory(userId, name, chapter) {
  const id = BigInt(userId);
  const existing = await findStory(id, name);
  if (!existing) return false;

  try {
    await runDbQuery(() =>
      prisma.story.update({
        where: { id: existing.id },
        data: { chapter },
      })
    );
    return true;
  } catch (error) {
    // Handle concurrent deletion between findStory and update
    if (
      error?.cause instanceof Prisma.PrismaClientKnownRequestError &&
      error.cause.code === "P2025"
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Delete a specific story by name for a user. Returns false if not found.
 * @param {number|string|bigint} userId
 * @param {string} name
 * @returns {Promise<boolean>}
 */
export async function deleteStory(userId, name) {
  const id = BigInt(userId);
  const existing = await findStory(id, name);
  if (!existing) return false;

  try {
    await runDbQuery(() =>
      prisma.story.delete({
        where: { id: existing.id },
      })
    );
    return true;
  } catch (error) {
    // Handle concurrent deletion between findStory and delete
    if (
      error?.cause instanceof Prisma.PrismaClientKnownRequestError &&
      error.cause.code === "P2025"
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Delete all stories for a specific user.
 * @param {number|string|bigint} userId
 * @returns {Promise<void>}
 */
export async function deleteAllStories(userId) {
  await runDbQuery(() =>
    prisma.story.deleteMany({
      where: { userId: BigInt(userId) },
    })
  );
}
