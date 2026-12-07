const http = require("node:http");
const { createHash } = require("node:crypto");
const { createWorker } = require("tesseract.js");

const token = process.env.TELEGRAM_BOT_TOKEN;
const publicUrl = process.env.RENDER_EXTERNAL_URL;
const allowedUsers = new Set(
  (process.env.ALLOWED_TELEGRAM_IDS || "").split(",").map(id => id.trim())
);

if (!token || !publicUrl) {
  console.error("Missing TELEGRAM_BOT_TOKEN or Render public URL.");
  process.exit(1);
}

const webhookSecret = createHash("sha256").update(token).digest("hex");
let readingReceipt = false;

async function telegram(method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram ${method} failed (${response.status}).`);
  }
  return result.result;
}

function reply(chatId, text) {
  return telegram("sendMessage", { chat_id: chatId, text });
}

function receiptPreview(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  function field(label) {
    const index = lines.findIndex(line => label.test(line));
    if (index === -1) return "";
    return lines[index].replace(label, "").trim() || lines[index + 1] || "";
  }

  const amounts = [...new Set(
    [...text.matchAll(/\b(?:RM|MYR)\s*(\d[\d,]*\.\d{2})\b/gi)]
      .map(match => match[1].replace(/,/g, ""))
  )];

  const amount = amounts.length === 1
    ? `RM ${amounts[0]}`
    : amounts.length > 1
      ? `Check which amount is correct: ${amounts.map(value => `RM ${value}`).join(", ")}`
      : "Could not read";

  const date =
    field(/^(?:transaction date|payment date|date and time|date & time)\s*:?\s*/i) ||
    text.match(/\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})\b/)?.[0];

  const payee = field(/^(?:paid to|merchant(?: name)?|recipient)(?=\s|:|$)\s*:?\s*/i);
  const reference = field(/^(?:transaction (?:id|no\.?)|reference(?: (?:id|no\.?|number))?)(?=\s|:|$)\s*:?\s*/i);

  return [
    "Receipt preview — please verify against your screenshot",
    `Amount: ${amount}`,
    `Date: ${date || "Could not read"}`,
    `Payee: ${payee || "Could not read"}`,
    `Reference: ${reference || "Could not read"}`,
    "",
    "No transaction has been added to Actual.",
  ].join("\n");
}

async function readReceipt(fileId) {
  const file = await telegram("getFile", { file_id: fileId });
  const response = await fetch(
    `https://api.telegram.org/file/bot${token}/${file.file_path}`,
    { signal: AbortSignal.timeout(15000) }
  );

  if (!response.ok) throw new Error("Could not download the image.");

  const image = Buffer.from(await response.arrayBuffer());
  const worker = await createWorker("eng");
  try {
    const result = await worker.recognize(image);
    return receiptPreview(result.data.text);
  } finally {
    await worker.terminate();
  }
}

async function handleMessage(message) {
  if (message?.chat?.type !== "private") return;

  const chatId = message.chat.id;
  const userId = String(message.from?.id);
  const command = message.text?.trim().split(/\s+/)[0]?.split("@")[0];

  if (command === "/id") {
    await reply(chatId, `Your Telegram user ID is ${userId}.`);
    return;
  }

  if (command === "/start" || command === "/help") {
    await reply(chatId, "Expenses Bot is working. Send a receipt for a preview, or use /id for setup.");
    return;
  }

  const file =
    message.photo?.at(-1) ||
    (message.document?.mime_type?.startsWith("image/") ? message.document : null);

  if (!file) return;

  if (!allowedUsers.has(userId)) {
    await reply(chatId, "Receipt reading is not enabled for your account. Use /id for setup.");
    return;
  }

  if (file.file_size > 5 * 1024 * 1024) {
    await reply(chatId, "Please send an image under 5 MB.");
    return;
  }

  if (readingReceipt) {
    await reply(chatId, "I'm reading another receipt. Please resend this one when the first preview arrives.");
    return;
  }

  readingReceipt = true;
  try {
    await reply(chatId, "Reading your receipt…");
    await reply(chatId, await readReceipt(file.file_id));
  } catch {
    console.error("Receipt OCR failed.");
    await reply(chatId, "I couldn't read that image. Try a clear PNG or JPG screenshot.");
  } finally {
    readingReceipt = false;
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200).end("Expenses Bot is running. Receipt preview active.");
    return;
  }

  if (req.method !== "POST" || req.url !== "/telegram") {
    res.writeHead(404).end();
    return;
  }

  if (req.headers["x-telegram-bot-api-secret-token"] !== webhookSecret) {
    res.writeHead(403).end();
    return;
  }

  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { message } = JSON.parse(body);

    res.writeHead(200).end("OK");
    handleMessage(message).catch(() => console.error("Could not reply in Telegram."));
  } catch {
    res.writeHead(400).end();
  }
});

server.listen(process.env.PORT || 10000, "0.0.0.0", async () => {
  try {
    await telegram("setWebhook", {
      url: new URL("/telegram", publicUrl).href,
      secret_token: webhookSecret,
      allowed_updates: ["message"],
    });
    console.log("Telegram webhook registered. Receipt preview active.");
  } catch (error) {
    console.error("Webhook setup failed:", error.message);
    process.exit(1);
  }
});
