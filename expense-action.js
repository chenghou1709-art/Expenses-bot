const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");

function createExpenseAction({ importIntoActual, logFailure, accountName }) {
  const pending = new Map();
  const ttl = 10 * 60 * 1000;
  const destination = "Credit Card";

  function send(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  }

  function authorized(req) {
    const secret = process.env.EXPENSE_ACTION_KEY?.trim();
    if (!secret || secret.length < 32) return false;
    const actual = Buffer.from(req.headers.authorization || "");
    const expected = Buffer.from("Bearer " + secret);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4096) throw new Error("Request too large.");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  return async function expenseAction(req, res) {
    if (req.method !== "POST" || !authorized(req)) {
      send(res, 403, { error: "Access denied." });
      return;
    }
    if (accountName !== destination) {
      send(res, 503, { error: "Expected ACTUAL_ACCOUNT_NAME=Credit Card." });
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      send(res, 400, { error: "Expected a small JSON object." });
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      send(res, 400, { error: "Expected a JSON object." });
      return;
    }

    const now = Date.now();
    for (const [id, draft] of pending) {
      if (draft.expiresAt <= now && !draft.inProgress) pending.delete(id);
    }

    if (req.url === "/gpt/expenses/preview") {
      const { date, amount_sen: amountSen } = body;
      const payee = typeof body.payee === "string" ? body.payee.trim() : "";
      const notes = typeof body.notes === "string" ? body.notes.trim() : "";
      const reference = typeof body.reference === "string" ? body.reference.trim() : "";
      const parsed = new Date(date + "T00:00:00Z");
      if (typeof date !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(date) ||
          !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date ||
          !Number.isSafeInteger(amountSen) || amountSen <= 0 || amountSen > 100000000 ||
          !payee || payee.length > 150 || notes.length > 300 || reference.length > 150) {
        send(res, 400, { error: "Provide one valid MYR expense with a date, a payee and a positive amount in sen." });
        return;
      }
      if (pending.size >= 100) {
        send(res, 429, { error: "Too many open previews. Try again in a few minutes." });
        return;
      }
      const identity = JSON.stringify([destination, date, amountSen, payee.toLowerCase().replace(/\s+/g, " "), reference]);
      const importedId = "gpt-" + createHash("sha256").update(identity).digest("hex");
      const id = randomBytes(18).toString("hex");
      pending.set(id, {
        transaction: { date, amount: -amountSen, payee_name: payee, notes, imported_id: importedId, cleared: false },
        expiresAt: now + ttl,
      });
      send(res, 200, { preview_id: id, account: destination, date, amount_sen: amountSen, currency: "MYR", payee, notes, expires_in_seconds: 600 });
      return;
    }

    const draft = pending.get(body.preview_id);
    if (!draft || draft.expiresAt <= now) {
      send(res, 404, { error: "Preview expired or missing. Create a new preview." });
      return;
    }
    if (draft.result) {
      send(res, 200, { result: draft.result });
      return;
    }
    if (draft.inProgress) {
      send(res, 409, { error: "Import in progress. Check Actual before retrying." });
      return;
    }

    draft.inProgress = true;
    try {
      draft.result = await importIntoActual([draft.transaction], destination);
      send(res, 200, { result: draft.result });
    } catch (error) {
      logFailure("GPT expense import failed", error);
      send(res, 502, { error: "Actual import could not be verified. Check Actual before retrying." });
    } finally {
      draft.inProgress = false;
    }
  };
}

module.exports = { createExpenseAction };
