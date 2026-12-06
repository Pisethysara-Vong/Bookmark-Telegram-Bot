import { SYSTEM_PROMPT } from "./system-prompt.js";
import { commandSchema } from "./command-schema.js";
import { BotError, ERROR_CODES } from "../errors/bot-error.js";

const LITEROUTER_BASE_URL = "https://api.literouter.com/v1";
const DEFAULT_MODEL = "llama-3.1-8b-instruct:free";
const LLM_TIMEOUT_MS = 15000;

/**
 * Sends chat completion request to LiteRouter API and extracts raw message text.
 *
 * @param {string} userMessage - The raw message from the user
 * @returns {Promise<string>} The raw text response from the model
 */
async function callLlmApi(userMessage) {
  const model = process.env.LITEROUTER_MODEL || DEFAULT_MODEL;

  if (!process.env.LITEROUTER_API_KEY) {
    throw new BotError(
      ERROR_CODES.MODEL_AUTH_ERROR,
      "⚠️ The AI service is not configured (missing API key). Please contact the admin.",
      { isModelError: true, logMessage: "LITEROUTER_API_KEY is not set" }
    );
  }

  let response;
  try {
    response = await fetch(`${LITEROUTER_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.LITEROUTER_API_KEY}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userMessage },
        ],
        temperature: 0,
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new BotError(
        ERROR_CODES.MODEL_TIMEOUT,
        `⚠️ The AI model (${model}) timed out while processing your request. Please try again.`,
        { isModelError: true, cause: error }
      );
    }

    throw new BotError(
      ERROR_CODES.MODEL_UNAVAILABLE,
      `⚠️ Could not reach the AI service for model (${model}). Please try again later.`,
      {
        isModelError: true,
        cause: error,
        logMessage: `LiteRouter fetch error: ${error?.message || String(error)}`,
      }
    );
  }

  if (!response.ok) {
    const body = await response.text();
    console.error(`LiteRouter API error: ${response.status}`, body);

    if (response.status === 401 || response.status === 403) {
      throw new BotError(
        ERROR_CODES.MODEL_AUTH_ERROR,
        "⚠️ The AI service authentication failed. Please contact the admin to check the API key.",
        { isModelError: true, logMessage: `LiteRouter auth error: HTTP ${response.status}` }
      );
    }

    if (response.status === 429) {
      throw new BotError(
        ERROR_CODES.MODEL_RATE_LIMITED,
        "⚠️ The AI service is currently busy (rate limit reached). Please wait a moment and try again.",
        { isModelError: true, logMessage: "LiteRouter rate limited: HTTP 429" }
      );
    }

    throw new BotError(
      ERROR_CODES.MODEL_UNAVAILABLE,
      `⚠️ The AI model (${model}) is not responding (HTTP ${response.status}). Please try again later or contact the admin to switch models.`,
      { isModelError: true }
    );
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new BotError(
      ERROR_CODES.MODEL_UNAVAILABLE,
      `⚠️ The AI model (${model}) returned an unreadable response. Please try again later.`,
      { isModelError: true, cause: error }
    );
  }

  const rawContent = data.choices?.[0]?.message?.content;

  if (!rawContent) {
    throw new BotError(
      ERROR_CODES.MODEL_UNAVAILABLE,
      `⚠️ The AI model (${model}) returned an empty response. Please try again later.`,
      { isModelError: true }
    );
  }

  return rawContent;
}

/**
 * Extracts and parses JSON from the raw LLM response.
 *
 * @param {string} rawContent - The raw text from the LLM
 * @returns {object} The parsed JSON object
 */
function extractJson(rawContent) {
  const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    // Some models return just "UNKNOWN" as plain text instead of JSON
    if (rawContent.toUpperCase().includes("UNKNOWN")) {
      return { command: "UNKNOWN", parameters: {} };
    }
    throw new BotError(
      ERROR_CODES.PARSER_INVALID_RESPONSE,
      "⚠️ I had trouble understanding the AI response for your request. Please try rephrasing your message.",
      { logMessage: `Could not extract JSON from LLM response: ${rawContent}` }
    );
  }

  try {
    return JSON.parse(jsonMatch[0]);
  } catch (error) {
    throw new BotError(
      ERROR_CODES.PARSER_INVALID_RESPONSE,
      "⚠️ I had trouble understanding the AI response for your request. Please try rephrasing your message.",
      {
        cause: error,
        logMessage: `Invalid JSON from LLM: ${jsonMatch[0]}`,
      }
    );
  }
}

/**
 * Builds a helpful error message when Zod validation fails on a parsed command.
 *
 * @param {unknown} parsed
 * @returns {string}
 */
function buildValidationErrorMessage(parsed) {
  const cmd = parsed?.command;
  const params = parsed?.parameters && typeof parsed.parameters === "object"
    ? parsed.parameters
    : {};

  if (cmd === "ADD" || cmd === "UPDATE") {
    const hasValidName = typeof params.name === "string" && params.name.trim().length > 0;
    const chapter = params.chapter;

    if (!hasValidName && (chapter === null || chapter === undefined)) {
      return '⚠️ Please include both the story name and chapter number (e.g., "Add Solo Leveling 10").';
    }
    if (!hasValidName) {
      return '⚠️ Please specify the story name (e.g., "Add Solo Leveling 10").';
    }
    if (chapter === null || chapter === undefined) {
      const verb = cmd === "ADD" ? "Add" : "Update";
      return `⚠️ Please include the chapter number (e.g., "${verb} ${params.name.trim()} 10").`;
    }
    if (typeof chapter === "number" && chapter < 0) {
      return "⚠️ Chapter number cannot be negative.";
    }
    if (typeof chapter === "number" && !Number.isInteger(chapter)) {
      return "⚠️ Chapter must be a whole number (e.g., 10).";
    }
    return '⚠️ Please include a valid story name and whole chapter number (e.g., "Add Solo Leveling 10").';
  }

  if (cmd === "LIST_SPECIFIC" || cmd === "DELETE_SPECIFIC") {
    const action = cmd === "LIST_SPECIFIC" ? "check" : "delete";
    const example = cmd === "LIST_SPECIFIC" ? "Check Solo Leveling" : "Delete Solo Leveling";
    return `⚠️ Please specify which story you want to ${action} (e.g., "${example}").`;
  }

  return "⚠️ I couldn't understand that command format. Please try rephrasing your request.";
}

/**
 * Validates parsed command object using Zod schema.
 *
 * @param {object} parsed - The parsed JSON command candidate
 * @returns {{command: string, parameters: object}} Validated command object
 */
function validateCommand(parsed) {
  const result = commandSchema.safeParse(parsed);

  if (!result.success) {
    console.error("Zod validation failed:", result.error.format());
    throw new BotError(
      ERROR_CODES.VALIDATION_ERROR,
      buildValidationErrorMessage(parsed),
      { logMessage: "Command validation failed" }
    );
  }

  return result.data;
}

/**
 * Call the LiteRouter chat completions API and parse the response
 * into a validated command object.
 *
 * @param {string} userMessage - The raw message from the user
 * @returns {Promise<{command: string, parameters: object}>}
 * @throws {BotError} On API or validation failure
 */
export async function parseCommand(userMessage) {
  const rawContent = await callLlmApi(userMessage);
  const parsed = extractJson(rawContent);
  return validateCommand(parsed);
}
