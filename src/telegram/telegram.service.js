const MAX_MESSAGE_LENGTH = 4096;
const TELEGRAM_TIMEOUT_MS = 10000;

/**
 * Splits a long message into chunks within Telegram's 4096-character limit.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function splitTelegramMessage(text) {
  if (text.length <= MAX_MESSAGE_LENGTH) {
    return [text];
  }

  const chunks = [];
  let remaining = text;

  while (remaining.length > MAX_MESSAGE_LENGTH) {
    let splitIdx = remaining.lastIndexOf("\n", MAX_MESSAGE_LENGTH);
    if (splitIdx <= 0) {
      splitIdx = MAX_MESSAGE_LENGTH;
    }
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).replace(/^\n/, "");
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

/**
 * Send a text message to a Telegram chat, splitting into chunks if needed.
 * @param {number|string} chatId
 * @param {string} text
 */
export async function sendMessage(chatId, text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const chunks = splitTelegramMessage(String(text));

  for (const chunk of chunks) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunk,
      }),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });

    const body = await response.text();

    if (!response.ok) {
      throw new Error(
        `Telegram sendMessage failed: ${response.status} ${body}`
      );
    }
  }
}
