import { Router } from "express";
import { waitUntil } from "@vercel/functions";
import { parseCommand } from "../parser/command-parser.js";
import { sendMessage } from "./telegram.service.js";
import { redisGet, redisSet, redisDel } from "../database/redis/redis.js";
import { createUser } from "../database/postgresql/db.js";
import { getUserErrorMessage } from "../errors/bot-error.js";
import { handleAdd } from "../commands/add.js";
import { handleUpdate } from "../commands/update.js";
import { handleListAll } from "../commands/list-all.js";
import { handleListSpecific } from "../commands/list-specific.js";
import {
  handleDeleteAll,
  deleteAllConfirmationPrompt,
} from "../commands/delete-all.js";
import { handleDeleteSpecific } from "../commands/delete-specific.js";

export const webhookRouter = Router();

const MAX_INPUT_LENGTH = 1000;
const UNSUPPORTED_MEDIA_KEYS = [
  "photo",
  "video",
  "audio",
  "voice",
  "document",
  "sticker",
  "animation",
  "video_note",
];

const getConfirmationKey = (userId) => `pending_confirmation:${userId}`;

/**
 * Builds a friendly introductory message for the /start command.
 *
 * @param {string|null} firstName
 * @returns {string}
 */
function getIntroMessage(firstName) {
  const greeting = firstName ? `Hello ${firstName}!` : "Hello!";
  return (
    `👋 ${greeting} Welcome to Bookmark Bot!\n\n` +
    `I help you track your reading progress for manga, manhwa, novels, and books.\n\n` +
    `📖 How to use:\n` +
    `• Add a bookmark: "Add Survival Supremacy 10"\n` +
    `• Update progress: "Update Survival Supremacy to 12"\n` +
    `• View all bookmarks: "Show all" or "List bookmarks"\n` +
    `• View specific story: "Check Survival Supremacy"\n` +
    `• Delete a story: "Delete Survival Supremacy"\n` +
    `• Delete all stories: "Delete all"\n\n` +
    `Just send me a message in natural language and I'll take care of it!`
  );
}

/**
 * Handles pending confirmation actions (such as DELETE_ALL confirmation) stored in Redis.
 *
 * @param {number|string} chatId - The Telegram chat ID
 * @param {number|string|bigint} userId - The Telegram user ID
 * @param {string} userText - The raw user message text
 * @param {object} deps - Resolved service dependencies
 * @returns {Promise<boolean>} True if a pending action was handled, false otherwise
 */
async function handlePendingConfirmation(chatId, userId, userText, deps) {
  const confirmationKey = getConfirmationKey(userId);
  const pendingAction = await deps.redisGet(confirmationKey);

  if (!pendingAction) {
    return false;
  }

  if (pendingAction === "DELETE_ALL") {
    await deps.redisDel(confirmationKey);

    if (userText.toUpperCase() === "YES") {
      const reply = await deps.handleDeleteAll(userId);
      await deps.sendMessage(chatId, reply);
    } else {
      await deps.sendMessage(chatId, "❌ Delete cancelled.");
    }
    return true;
  }

  return false;
}

/**
 * Routes and executes the parsed command to its appropriate handler.
 *
 * @param {number|string|bigint} userId - The Telegram user ID
 * @param {{command: string, parameters: object}} command - Parsed command object
 * @param {object} deps - Resolved service dependencies
 * @returns {Promise<string>} Reply message to send back to the user
 */
async function executeCommand(userId, command, deps) {
  switch (command.command) {
    case "ADD":
      return await deps.handleAdd(userId, command.parameters);

    case "UPDATE":
      return await deps.handleUpdate(userId, command.parameters);

    case "LIST_ALL":
      return await deps.handleListAll(userId);

    case "LIST_SPECIFIC":
      return await deps.handleListSpecific(userId, command.parameters);

    case "DELETE_ALL": {
      const confirmationKey = getConfirmationKey(userId);
      // Store pending confirmation in Redis with 5 min (300s) TTL
      await deps.redisSet(confirmationKey, "DELETE_ALL", { ex: 300 });
      return deleteAllConfirmationPrompt();
    }

    case "DELETE_SPECIFIC":
      return await deps.handleDeleteSpecific(userId, command.parameters);

    case "UNKNOWN":
    default:
      return (
        `🤔 I didn't understand that command.\n\n` +
        `Try something like:\n` +
        `• "Add Solo Leveling 10"\n` +
        `• "Update Solo Leveling to 12"\n` +
        `• "Show all"\n` +
        `• "Check Solo Leveling"\n` +
        `• "Delete Solo Leveling"`
      );
  }
}

/**
 * Orchestrates incoming user message processing:
 * 1. Handles /start command (upserts user and sends intro)
 * 2. Validates basic text input constraints
 * 3. Checks and handles pending confirmations
 * 4. Sends initial acknowledgement
 * 5. Parses natural language text with LLM
 * 6. Executes mapped command and replies (sending friendly errors on any failure)
 *
 * @param {number|string} chatId - The Telegram chat ID
 * @param {{id: number|string, first_name?: string, username?: string}} user - Telegram user info
 * @param {string} userText - The raw user message text
 * @param {object} [overrides] - Optional dependency overrides for testing
 */
export async function processMessage(chatId, user, userText, overrides = {}) {
  const deps = {
    sendMessage,
    parseCommand,
    createUser,
    redisGet,
    redisSet,
    redisDel,
    handleAdd,
    handleUpdate,
    handleListAll,
    handleListSpecific,
    handleDeleteAll,
    handleDeleteSpecific,
    ...overrides,
  };

  try {
    const userId = user.id;

    // Exception for /start command: create user record and send intro immediately
    if (userText === "/start" || userText.startsWith("/start ")) {
      let intro = getIntroMessage(user.first_name);
      try {
        await deps.createUser(userId, user.first_name, user.username);
      } catch (err) {
        console.error("Failed to create user on /start:", err);
        intro += `\n\n${getUserErrorMessage(err)}`;
      }

      try {
        await deps.redisDel(getConfirmationKey(userId));
      } catch (err) {
        console.error("Failed to clear pending confirmation on /start:", err);
      }

      await deps.sendMessage(chatId, intro);
      return;
    }

    if (!userText) {
      await deps.sendMessage(
        chatId,
        '⚠️ Please send a text command (e.g., "Add Solo Leveling 10").'
      );
      return;
    }

    if (userText.length > MAX_INPUT_LENGTH) {
      await deps.sendMessage(
        chatId,
        `⚠️ Your message is too long. Please keep your bookmark request under ${MAX_INPUT_LENGTH} characters.`
      );
      return;
    }

    const wasPendingHandled = await handlePendingConfirmation(
      chatId,
      userId,
      userText,
      deps
    );
    if (wasPendingHandled) {
      return;
    }

    // Send acknowledgement before the (slow) LLM call
    try {
      await deps.sendMessage(chatId, "⏳ Processing...");
    } catch (err) {
      console.warn("Failed to send processing indicator:", err?.message || err);
    }

    const command = await deps.parseCommand(userText);
    const reply = await executeCommand(userId, command, deps);
    await deps.sendMessage(chatId, reply);
  } catch (error) {
    console.error("Error in processMessage:", error);
    const userMessage = getUserErrorMessage(error);
    try {
      await deps.sendMessage(chatId, userMessage);
    } catch (sendError) {
      console.error("Failed to send error message to user:", sendError);
    }
  }
}

webhookRouter.post("/webhook", (req, res) => {
  try {
    const message = req.body?.message;

    if (!message || !message.chat?.id) {
      return res.sendStatus(200);
    }

    const chatId = message.chat.id;

    if (!message.text) {
      const hasMedia = UNSUPPORTED_MEDIA_KEYS.some((key) => Boolean(message[key]));
      if (hasMedia) {
        waitUntil(
          sendMessage(
            chatId,
            "⚠️ I can only understand text messages right now. Please send your bookmark request as text."
          ).catch((err) => {
            console.error("Failed to reply to non-text message:", err);
          })
        );
      }
      return res.sendStatus(200);
    }

    const user = message.from || { id: chatId };
    const userText = message.text.trim();

    // Keep serverless execution alive until processing finishes
    waitUntil(processMessage(chatId, user, userText));

    res.sendStatus(200);
  } catch (error) {
    console.error("Webhook route error:", error);
    if (!res.headersSent) {
      res.sendStatus(200);
    }
  }
});
