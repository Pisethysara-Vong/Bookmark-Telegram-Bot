import test from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import {
  BotError,
  ERROR_CODES,
  classifyDatabaseError,
  getUserErrorMessage,
  withTimeout,
} from "../src/errors/bot-error.js";
import { parseCommand } from "../src/parser/command-parser.js";
import { splitTelegramMessage } from "../src/telegram/telegram.service.js";
import { processMessage } from "../src/telegram/webhook.js";
import { prisma } from "../src/database/postgresql/prisma.js";
import {
  addStory,
  deleteStory,
  getAllStories,
  updateStory,
} from "../src/database/postgresql/db.js";
import { redisGet } from "../src/database/redis/redis.js";

test("withTimeout resolves before timeout and rejects on timeout", async () => {
  const ok = await withTimeout(Promise.resolve("done"), 100, () => new Error("timeout"));
  assert.equal(ok, "done");

  await assert.rejects(
    () =>
      withTimeout(
        new Promise((resolve) => setTimeout(() => resolve("late"), 100)),
        10,
        () => new BotError(ERROR_CODES.DATABASE_UNAVAILABLE, "DB timed out")
      ),
    (err) => err instanceof BotError && err.code === ERROR_CODES.DATABASE_UNAVAILABLE
  );
});

test("classifyDatabaseError and getUserErrorMessage identify Prisma connection failures", () => {
  const initErr = new Prisma.PrismaClientInitializationError(
    "Can't reach database server at `localhost:5432`",
    "6.19.3"
  );
  const classifiedInit = classifyDatabaseError(initErr);
  assert.equal(classifiedInit.code, ERROR_CODES.DATABASE_UNAVAILABLE);
  assert.match(getUserErrorMessage(initErr), /database is currently unavailable/i);

  const poolTimeoutErr = new Prisma.PrismaClientKnownRequestError("Timed out", {
    code: "P2024",
    clientVersion: "6.19.3",
  });
  assert.equal(classifyDatabaseError(poolTimeoutErr).code, ERROR_CODES.DATABASE_UNAVAILABLE);
  assert.match(getUserErrorMessage(poolTimeoutErr), /database is currently unavailable/i);

  const unknownDbErr = new Prisma.PrismaClientUnknownRequestError("Connection reset", {
    clientVersion: "6.19.3",
  });
  assert.equal(classifyDatabaseError(unknownDbErr).code, ERROR_CODES.DATABASE_UNAVAILABLE);

  const otherPrismaErr = new Prisma.PrismaClientKnownRequestError("Invalid input", {
    code: "P2000",
    clientVersion: "6.19.3",
  });
  assert.equal(classifyDatabaseError(otherPrismaErr).code, ERROR_CODES.DATABASE_ERROR);
  assert.match(getUserErrorMessage(otherPrismaErr), /database error occurred/i);

  assert.match(
    getUserErrorMessage(new Error("random bug")),
    /Something went wrong while processing your request/i
  );
});

test("parseCommand handles model errors, timeouts, invalid JSON, and validation errors", async () => {
  const origFetch = global.fetch;
  const origKey = process.env.LITEROUTER_API_KEY;
  const origModel = process.env.LITEROUTER_MODEL;

  try {
    process.env.LITEROUTER_MODEL = "test-model";

    // Missing API key
    delete process.env.LITEROUTER_API_KEY;
    await assert.rejects(
      () => parseCommand("Add Haikyuu 10"),
      (err) => err.isModelError === true && err.code === ERROR_CODES.MODEL_AUTH_ERROR
    );

    process.env.LITEROUTER_API_KEY = "test-key";

    // HTTP 503 model unavailable
    global.fetch = async () => new Response("Service Unavailable", { status: 503 });
    await assert.rejects(
      () => parseCommand("Add Haikyuu 10"),
      (err) =>
        err.isModelError === true &&
        err.code === ERROR_CODES.MODEL_UNAVAILABLE &&
        err.userMessage.includes("test-model") &&
        err.userMessage.includes("HTTP 503")
    );

    // HTTP 429 rate limited
    global.fetch = async () => new Response("Too Many Requests", { status: 429 });
    await assert.rejects(
      () => parseCommand("Add Haikyuu 10"),
      (err) => err.isModelError === true && err.code === ERROR_CODES.MODEL_RATE_LIMITED
    );

    // Timeout error
    global.fetch = async () => {
      const e = new Error("The operation was aborted due to timeout");
      e.name = "TimeoutError";
      throw e;
    };
    await assert.rejects(
      () => parseCommand("Add Haikyuu 10"),
      (err) => err.isModelError === true && err.code === ERROR_CODES.MODEL_TIMEOUT
    );

    // Network error
    global.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await assert.rejects(
      () => parseCommand("Add Haikyuu 10"),
      (err) => err.isModelError === true && err.code === ERROR_CODES.MODEL_UNAVAILABLE
    );

    // Empty LLM content
    global.fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), {
        status: 200,
      });
    await assert.rejects(
      () => parseCommand("Add Haikyuu 10"),
      (err) => err.isModelError === true && err.code === ERROR_CODES.MODEL_UNAVAILABLE
    );

    // Non-JSON response
    global.fetch = async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "Sorry I cannot help" } }] }),
        { status: 200 }
      );
    await assert.rejects(
      () => parseCommand("Add Haikyuu 10"),
      (err) => err.code === ERROR_CODES.PARSER_INVALID_RESPONSE
    );

    // Missing chapter in ADD
    global.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  command: "ADD",
                  parameters: { name: "Solo Leveling", chapter: null },
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    await assert.rejects(
      () => parseCommand("Add Solo Leveling"),
      (err) =>
        err.code === ERROR_CODES.VALIDATION_ERROR &&
        err.userMessage.includes("chapter number") &&
        err.userMessage.includes("Solo Leveling")
    );

    // Negative chapter
    global.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  command: "UPDATE",
                  parameters: { name: "Solo Leveling", chapter: -5 },
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    await assert.rejects(
      () => parseCommand("Update Solo Leveling -5"),
      (err) =>
        err.code === ERROR_CODES.VALIDATION_ERROR &&
        err.userMessage.includes("cannot be negative")
    );

    // Missing story name in DELETE_SPECIFIC
    global.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  command: "DELETE_SPECIFIC",
                  parameters: { name: "   " },
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    await assert.rejects(
      () => parseCommand("Delete"),
      (err) =>
        err.code === ERROR_CODES.VALIDATION_ERROR &&
        err.userMessage.includes("which story you want to delete")
    );
  } finally {
    global.fetch = origFetch;
    if (origKey === undefined) delete process.env.LITEROUTER_API_KEY;
    else process.env.LITEROUTER_API_KEY = origKey;
    if (origModel === undefined) delete process.env.LITEROUTER_MODEL;
    else process.env.LITEROUTER_MODEL = origModel;
  }
});

test("db.js classifies connection errors and handles P2002 / P2025 race conditions", async () => {
  const origFindMany = prisma.story.findMany;
  const origFindFirst = prisma.story.findFirst;
  const origCreate = prisma.story.create;
  const origUpdate = prisma.story.update;
  const origDelete = prisma.story.delete;

  try {
    prisma.story.findMany = async () => {
      throw new Prisma.PrismaClientInitializationError(
        "Can't reach database server",
        "6.19.3"
      );
    };

    await assert.rejects(
      () => getAllStories(123),
      (err) => err instanceof BotError && err.code === ERROR_CODES.DATABASE_UNAVAILABLE
    );

    // Concurrent duplicate add (P2002) returns false gracefully
    prisma.story.findFirst = async () => null;
    prisma.story.create = async () => {
      throw new Prisma.PrismaClientKnownRequestError("Unique failed", {
        code: "P2002",
        clientVersion: "6.19.3",
      });
    };
    assert.equal(await addStory(123, "Haikyuu", 10), false);

    // Concurrent delete before update/delete (P2025) returns false gracefully
    prisma.story.findFirst = async () => ({ id: 1, name: "Haikyuu", chapter: 10 });
    prisma.story.update = async () => {
      throw new Prisma.PrismaClientKnownRequestError("Not found", {
        code: "P2025",
        clientVersion: "6.19.3",
      });
    };
    assert.equal(await updateStory(123, "Haikyuu", 11), false);

    prisma.story.delete = async () => {
      throw new Prisma.PrismaClientKnownRequestError("Not found", {
        code: "P2025",
        clientVersion: "6.19.3",
      });
    };
    assert.equal(await deleteStory(123, "Haikyuu"), false);
  } finally {
    prisma.story.findMany = origFindMany;
    prisma.story.findFirst = origFindFirst;
    prisma.story.create = origCreate;
    prisma.story.update = origUpdate;
    prisma.story.delete = origDelete;
  }
});

test("redisGet throws REDIS_UNAVAILABLE when Redis credentials are missing", async () => {
  const origUrl = process.env.UPSTASH_REDIS_REST_URL;
  const origToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    await assert.rejects(
      () => redisGet("pending_confirmation:1"),
      (err) => err instanceof BotError && err.code === ERROR_CODES.REDIS_UNAVAILABLE
    );
  } finally {
    if (origUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = origUrl;
    if (origToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = origToken;
  }
});

test("splitTelegramMessage chunks long messages within 4096 characters", () => {
  const line = "1. Some Very Long Story Title — Chapter 100\n";
  const longText = line.repeat(120); // > 5000 chars
  const chunks = splitTelegramMessage(longText);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 4096);
  }
});

test("processMessage sends user-friendly replies for DB, Redis, model, input, and /start failures", async () => {
  const baseUser = { id: 42, first_name: "Sara", username: "sara" };

  // 1. DB not responding during command execution
  {
    const sent = [];
    await processMessage(42, baseUser, "Show all", {
      sendMessage: async (_id, text) => sent.push(text),
      redisGet: async () => null,
      parseCommand: async () => ({ command: "LIST_ALL", parameters: {} }),
      handleListAll: async () => {
        throw new BotError(
          ERROR_CODES.DATABASE_UNAVAILABLE,
          "⚠️ The database is currently unavailable or not responding. Please try again later."
        );
      },
    });
    assert.deepEqual(sent, [
      "⏳ Processing...",
      "⚠️ The database is currently unavailable or not responding. Please try again later.",
    ]);
  }

  // 2. Redis not responding during confirmation lookup
  {
    const sent = [];
    await processMessage(42, baseUser, "YES", {
      sendMessage: async (_id, text) => sent.push(text),
      redisGet: async () => {
        throw new BotError(
          ERROR_CODES.REDIS_UNAVAILABLE,
          "⚠️ Temporary session storage is currently unavailable. Please try again later."
        );
      },
    });
    assert.deepEqual(sent, [
      "⚠️ Temporary session storage is currently unavailable. Please try again later.",
    ]);
  }

  // 3. DB not responding during DELETE_ALL confirmation execution
  {
    const sent = [];
    await processMessage(42, baseUser, "YES", {
      sendMessage: async (_id, text) => sent.push(text),
      redisGet: async () => "DELETE_ALL",
      redisDel: async () => 1,
      handleDeleteAll: async () => {
        throw new Prisma.PrismaClientInitializationError("DB down", "6.19.3");
      },
    });
    assert.deepEqual(sent, [
      "⚠️ The database is currently unavailable or not responding. Please try again later.",
    ]);
  }

  // 4. /start when DB and Redis fail still sends intro + DB warning
  {
    const sent = [];
    await processMessage(42, baseUser, "/start", {
      sendMessage: async (_id, text) => sent.push(text),
      createUser: async () => {
        throw new Prisma.PrismaClientInitializationError("DB down", "6.19.3");
      },
      redisDel: async () => {
        throw new BotError(ERROR_CODES.REDIS_UNAVAILABLE, "Redis down");
      },
    });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Welcome to Bookmark Bot/);
    assert.match(sent[0], /database is currently unavailable/i);
  }

  // 5. Empty and overly long inputs
  {
    const sent = [];
    await processMessage(42, baseUser, "", {
      sendMessage: async (_id, text) => sent.push(text),
    });
    await processMessage(42, baseUser, "a".repeat(1001), {
      sendMessage: async (_id, text) => sent.push(text),
    });
    assert.match(sent[0], /Please send a text command/);
    assert.match(sent[1], /message is too long/);
  }

  // 6. Transient failure on "Processing..." does not stop the command
  {
    const sent = [];
    let callCount = 0;
    await processMessage(42, baseUser, "Show all", {
      sendMessage: async (_id, text) => {
        callCount += 1;
        if (callCount === 1) throw new Error("Telegram blip");
        sent.push(text);
      },
      redisGet: async () => null,
      parseCommand: async () => ({ command: "LIST_ALL", parameters: {} }),
      handleListAll: async () => "📭 No stories saved yet.",
    });
    assert.deepEqual(sent, ["📭 No stories saved yet."]);
  }

  // 7. Fallback error sendMessage failure does not throw unhandled rejection
  await assert.doesNotReject(() =>
    processMessage(42, baseUser, "Show all", {
      sendMessage: async () => {
        throw new Error("Telegram down");
      },
      redisGet: async () => {
        throw new Error("Redis down");
      },
    })
  );
});

