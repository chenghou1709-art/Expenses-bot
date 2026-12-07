const http = require("node:http");
const { createHash } = require("node:crypto");
const { createWorker } = require("tesseract.js");

const token = process.env.TELEGRAM_BOT_TOKEN;
const publicUrl = process.env.RENDER_EXTERNAL_URL;
const accountName = process.env.ACTUAL_ACCOUNT_NAME?.trim() || "Trip 2026";
const allowedUsers = new Set(
  (process.env.ALLOWED_TELEGRAM_IDS || "")
    .split(",")
    .map(id => id.trim())
    .filter(Boolean)
);

if (!token || !publicUrl) {
  console.error("Missing TELEGRAM_BOT_TOKEN or Render public URL.");
  process.exit(1);
}

const webhookSecret = createHash("sha256").update(token).digest("hex");
const maxImageSize = 5 * 1024 * 1024;
let readingReceipt = false;

function logFailure(stage, error) {
  const detail = String(error?.message || error).replaceAll(token, "[redacted]");
  console.error(`${stage}: ${detail}`);
}

async function withNetworkRetry(request, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const cause = error.cause;
      const codes = cause?.errors?.map(item => item.code).filter(Boolean);
      const reason = cause?.code || codes?.join(", ") || error.code || error.name;
      if (attempt === attempts) {
        throw new Error(`${error.message} (${reason})`);
      }
      console.warn(`Network request failed (${reason}). Retrying ${attempt}/${attempts - 1}.`);
      await new Promise(resolve => setTimeout(resolve, attempt * 1000));
    }
  }
}

async function telegram(method, payload) {
  const attempts = method === "getFile" || method === "setWebhook" ? 3 : 1;
  const response = await withNetworkRetry(
    () => fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    }),
    attempts
  );

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram ${method} failed (${response.status}): ${result.description || "unknown error"}`);
  }
  return result.result;
}

function reply(chatId, text) {
  return telegram("sendMessage", { chat_id: chatId, text });
}

function receiptPreview(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const paidLabel = /^(?:you\s+paid|amount\s+paid)(?=\s|:|$)\s*:?\s*/i;
  const payeeLabel = /^(?:recipient\s+id\s+no\.?|paid\s+to|to|merchant(?:\s+name)?|recipient(?!\s+(?:reference|id)))(?=\s|:|$)\s*:?\s*/i;
  const dateLabel = /^(?:payment\s+time|transaction\s+date|payment\s+date|date\s+and\s+time|date\s*&\s*time)(?=\s|:|$)\s*:?\s*/i;
  const referenceLabel = /^(?:transaction\s+(?:id|no\.?|number)|reference(?:\s+(?:id|no\.?|number))?)(?=\s|:|$)\s*:?\s*/i;
  const otherLabel = /^(?:recipient\s+reference|payment\s+details|total\s+rewards?|rewards?|view\s+more)(?=\s|:|$)/i;
  const labels = [paidLabel, payeeLabel, dateLabel, referenceLabel, otherLabel];

  function field(label) {
    const index = lines.findIndex(line => label.test(line));
    if (index < 0) return "";

    const inline = lines[index].replace(label, "").trim();
    const next = lines[index + 1] || "";
    return inline || (labels.some(other => other.test(next)) ? "" : next);
  }

  function amountsIn(value) {
    return [...new Set(
      [...value.matchAll(/\b(?:RM|MYR)\s*(\d[\d,]*\.\d{2})\b/gi)]
        .map(match => match[1].replace(/,/g, ""))
    )];
  }

  const paid = amountsIn(field(paidLabel));
  const candidates = paid.length ? paid : amountsIn(text);
  let amount = "Could not read";

  if (paid.length === 1) {
    amount = `RM ${paid[0]}`;
  } else if (candidates.length) {
    amount = `Please verify ${candidates.map(value => `RM ${value}`).join(" or ")}`;
  }

  const date = field(dateLabel) ||
    text.match(/\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})\b/)?.[0];

  const payee = field(payeeLabel).replace(/^[^\p{L}\p{N}]+/u, "").trim();

  return [
    "Receipt preview — please verify against your screenshot",
    `Amount: ${amount}`,
    `Date: ${date || "Could not read"}`,
    `Payee: ${payee || "Could not read"}`,
    `Reference: ${field(referenceLabel) || "Could not read"}`,
    "",
    "No transaction has been added to Actual.",
  ].join("\n");
}

function historyPreview(text) {
  const dateLabel = /^Transaction\s+Date\s*:\s*/i;
  const amountAtEnd = /([−–-]?)\s*RM\s*(\d[\d,]*\.\d{2})\s*$/i;
  const heading = /^(?:Transactions\b|Transaction History\b|Yesterday$|Today$|\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$)/i;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  const rows = [];
  let descriptionLines = [];
  let unreadableRows = 0;

  for (const line of lines) {
    if (heading.test(line)) {
      if (descriptionLines.some(value => amountAtEnd.test(value))) unreadableRows++;
      descriptionLines = [];
      continue;
    }

    if (!dateLabel.test(line)) {
      descriptionLines.push(line);
      continue;
    }

    const description = descriptionLines.join(" ");
    descriptionLines = [];

    const dateLine = line.replace(dateLabel, "");
    const dateMatch = dateLine.match(
      /^(\d{1,2}|OS)\s+([A-Za-z]{3})\s+(\d{4})\b/i
    );
    const rawDate = dateMatch ? dateMatch[0] : "";
    const date = rawDate.replace(/^OS(?=\s)/i, "05");

    // OCR can put the amount on the merchant line or after the date.
    const dateLineRemainder = dateLine.slice(rawDate.length).trim();
    const merchantAmount = description.match(amountAtEnd);
    const dateLineAmount = dateLineRemainder.match(amountAtEnd);
    const amount = merchantAmount || dateLineAmount;
    const payee = merchantAmount
      ? description.slice(0, merchantAmount.index).trim()
      : description.trim();

    if (!amount || !payee || !/^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$/.test(date)) {
      unreadableRows++;
      continue;
    }

    const signedAmount = `${amount[1] ? "−" : "+"}RM${amount[2]}`;
    const paymentReview = /PYMT@|SPAYLATER|GRABPAY/i.test(payee);
    const flags = [];
    if (paymentReview) flags.push("check payment type");
    if (date !== rawDate) flags.push("verify date");

    rows.push(
      `${rows.length + 1}. ${date} · ${signedAmount} · ${payee}` +
      (flags.length ? ` [${flags.join(", ")}]` : "")
    );
  }

  if (descriptionLines.some(value => amountAtEnd.test(value))) unreadableRows++;

  return [
    `Transaction history preview · ${accountName}`,
    `${rows.length} readable rows${unreadableRows ? ` · ${unreadableRows} incomplete` : ""}`,
    "",
    ...rows,
    "",
    "Compare the row count, signs and amounts with the screenshot. Nothing was added to Actual.",
  ].join("\n");
}

async function readImage(fileId) {
  let stage = "Telegram file lookup";
  let worker;

  try {
    const file = await telegram("getFile", { file_id: fileId });
    if (!file.file_path) throw new Error("Telegram did not return a file path.");

    stage = "Image download";
    const download = await withNetworkRetry(async () => {
      const response = await fetch(
        `https://api.telegram.org/file/bot${token}/${file.file_path}`,
        { signal: AbortSignal.timeout(20000) }
      );
      return response.ok
        ? { image: Buffer.from(await response.arrayBuffer()) }
        : { status: response.status };
    });
    if (!download.image) throw new Error(`HTTP ${download.status}`);

    const image = download.image;
    if (!image.length || image.length > maxImageSize) {
      throw new Error("Image is empty or exceeds 5 MB.");
    }

    stage = "OCR startup";
    worker = await createWorker("eng");

    stage = "OCR first pass";
    const result = await worker.recognize(image);
    const text = result.data.text;
    const dateCount = (text.match(/Transaction\s+Date\s*:/gi) || []).length;
    const isHistory = /Transaction\s+History/i.test(text) || dateCount > 1;

    if (isHistory) {
      stage = "OCR transaction history";
      await worker.setParameters({ tessedit_pageseg_mode: "6" });
      const batch = await worker.recognize(image);

      stage = "Transaction history parser";
      return historyPreview(batch.data.text);
    }

    stage = "Single receipt parser";
    return receiptPreview(text);
  } catch (error) {
    throw new Error(`${stage}: ${error?.message || error}`);
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch (error) {
        logFailure("OCR cleanup failed", error);
      }
    }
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
    await reply(chatId, "Expenses Bot is working. Send a receipt or transaction-history screenshot for a preview.");
    return;
  }

  const document = message.document;
  const isImageFile =
    document?.mime_type?.startsWith("image/") ||
    /\.(png|jpe?g|webp)$/i.test(document?.file_name || "");
  const file = message.photo?.at(-1) || (isImageFile ? document : null);

  if (!file) return;

  if (!allowedUsers.has(userId)) {
    await reply(chatId, "Receipt reading is not enabled for your account. Use /id for setup.");
    return;
  }

  if (file.file_size > maxImageSize) {
    await reply(chatId, "Please send an image under 5 MB.");
    return;
  }

  if (readingReceipt) {
    await reply(chatId, "I'm reading another image. Please resend yours when the first preview arrives.");
    return;
  }

  readingReceipt = true;
  try {
    await reply(chatId, "Reading your image…");
    const preview = await readImage(file.file_id);
    const messageText = preview.length <= 3900
      ? preview
      : "The preview is too long. Send fewer transactions per screenshot so you can verify every row.";
    await reply(chatId, messageText);
  } catch (error) {
    logFailure("Receipt processing failed", error);
    await reply(chatId, "Receipt processing failed. Check Render Logs for the error.");
  } finally {
    readingReceipt = false;
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200).end("Expenses Bot is running. Batch preview active.");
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
    handleMessage(message).catch(error => logFailure("Telegram reply failed", error));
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
    console.log("Telegram webhook registered. Batch preview and network retries active.");
  } catch (error) {
    logFailure("Webhook setup failed", error);
    process.exit(1);
  }
});
