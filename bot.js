const http = require("node:http");
const { createHash } = require("node:crypto");

const token = process.env.TELEGRAM_BOT_TOKEN;
const publicUrl = process.env.RENDER_EXTERNAL_URL;

if (!token || !publicUrl) {
  console.error("Missing TELEGRAM_BOT_TOKEN or Render public URL.");
  process.exit(1);
}

const webhookSecret = createHash("sha256").update(token).digest("hex");

async function telegram(method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`${method} failed: ${result.description || response.status}`);
  }

  return result.result;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200).end("Expenses Bot is running. Receipt handler v2 active.");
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
    for await (const chunk of req) {
      body += chunk;
    }

    const { message } = JSON.parse(body);

    if (message?.chat?.type !== "private") {
      res.writeHead(200).end("OK");
      return;
    }

    const command = message.text?.trim().split(/\s+/)[0]?.split("@")[0];
    const isPhoto = Boolean(message.photo?.length);
    const isImageFile =
      message.document?.mime_type?.startsWith("image/") ||
      /\.(png|jpe?g|webp|heic|heif)$/i.test(message.document?.file_name || "");

    const messageType = isPhoto
      ? "photo"
      : isImageFile
        ? "image file"
        : message.document
          ? "other file"
          : "other message";

    console.log(`Telegram received: ${messageType}`);

    if (command === "/start" || command === "/help") {
      await telegram("sendMessage", {
        chat_id: message.chat.id,
        text: "Expenses Bot is working. Receipt handler v2 active.",
      });
    } else if (isPhoto || isImageFile) {
      await telegram("sendMessage", {
        chat_id: message.chat.id,
        text: "Screenshot received. No transaction has been added yet.",
      });
    } else if (message.document) {
      await telegram("sendMessage", {
        chat_id: message.chat.id,
        text: "File received. Please send a photo or a PNG or JPG screenshot.",
      });
    }

    res.writeHead(200).end("OK");
  } catch (error) {
    console.error("Could not process the Telegram update:", error.message);
    res.writeHead(500).end();
  }
});

server.listen(process.env.PORT || 10000, "0.0.0.0", async () => {
  try {
    await telegram("setWebhook", {
      url: new URL("/telegram", publicUrl).href,
      secret_token: webhookSecret,
      allowed_updates: ["message"],
    });
    console.log("Telegram webhook registered. Receipt handler v2 active.");
  } catch (error) {
    console.error("Webhook setup failed:", error.message);
    process.exit(1);
  }
});
