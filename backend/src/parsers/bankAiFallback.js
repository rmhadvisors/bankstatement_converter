// Last-resort bank statement reader: Gemini reads the page images when the normal parsers fail, find no
// rows, or leave the result at needs_review. Off unless BANK_AI_FALLBACK=true and GEMINI_BILLING_CONFIRMED=true.
// The AI result goes through the same checks as a parsed one (balance chain, page totals, opening + credits -
// debits = closing, printed totals). Only pages that fail are re-read, once; a result that still does not
// reconcile stays needs_review. No number is ever changed to make a check pass.
import { readFile } from "node:fs/promises";
import { claudeProvider } from "../invoice/extract.js";
import { estimateCostInr, geminiConfigured, geminiProvider, usageLine, vertexConfig } from "../invoice/gemini.js";
import { imageFileToJpeg, renderPdfPages, sniffType } from "../invoice/images.js";
import { mapWithConcurrency } from "./ocrExtractor.js";
import { parseDate, roundMoney } from "./parsers/common.js";
import { buildValidationReport, reviewStatus } from "./validation.js";

const PAGES_PER_CALL = 3;
const pagePx = () => Number(process.env.BANK_AI_IMAGE_PX) || 1600; // long side: small pages upload fast
const FULL_PAGE_PX = 3000; // a page that fails the checks is sent once more at this size
const AI_TIMEOUT_MS = 120_000; // one call, counted from the end of its upload; a call that times out is tried once more
const aiConcurrency = () => Number(process.env.BANK_AI_CONCURRENCY) || 4; // per call: .env loads after the imports
const TOLERANCE = 0.05;

const aiFallbackEnabled = (env = process.env) =>
  env.BANK_AI_FALLBACK === "true" && (Boolean(vertexConfig(env)) || env.GEMINI_BILLING_CONFIRMED === "true") && geminiConfigured(env);
// One reader, any model. BANK_READER_PRIMARY reads every page (default: Gemini Flash); BANK_READER_ESCALATE re-reads only the
// pages that fail the checks: "claude" (ANTHROPIC_API_KEY) or "gemini-pro" (GEMINI_MODEL_BANK_PRO). Unset = no escalation.
function bankReader(name, env = process.env) {
  if (name === "claude") return claudeProvider({ apiKey: env.ANTHROPIC_API_KEY || env.INVOICE_LLM_API_KEY, model: env.BANK_CLAUDE_MODEL || undefined });
  if (name === "gemini-pro") return env.GEMINI_MODEL_BANK_PRO ? geminiProvider({ model: env.GEMINI_MODEL_BANK_PRO }) : null;
  return geminiProvider({ model: env.GEMINI_MODEL_BANK || "gemini-3.8-flash" });
}
const bankReaders = (env = process.env) => ({ provider: bankReader(env.BANK_READER_PRIMARY || "gemini", env), escalate: env.BANK_READER_ESCALATE ? bankReader(env.BANK_READER_ESCALATE, env) : null });
const aiMaxPages = (env = process.env) => Number(env.BANK_AI_MAX_PAGES) || 60;

const num = { type: "number", nullable: true };
const str = { type: "string", nullable: true };
const READ_SCHEMA = {
  type: "object",
  properties: {
    bank: str, accountName: str, accountNumber: str, ifsc: str, period: str,
    openingBalance: num,
    creditCardStatement: { type: "boolean", nullable: true },
    printed: { type: "object", nullable: true, properties: { openingBalance: num, closingBalance: num, withdrawal: num, deposit: num } },
    pages: {
      type: "array",
      items: {
        type: "object",
        properties: {
          page: { type: "integer" },
          pageTotals: { type: "object", nullable: true, properties: { withdrawal: num, deposit: num } },
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: { date: { type: "string" }, description: { type: "string" }, chequeNo: str, withdrawal: num, deposit: num, balance: num },
              required: ["date", "description", "chequeNo", "withdrawal", "deposit", "balance"], // every key must be written (null if not printed): optional keys let the model stop after the first one
            },
          },
        },
        required: ["page", "rows"],
      },
    },
  },
  required: ["pages"],
};

const SYSTEM = `You transcribe bank statement page images into JSON. Copy every number exactly as printed; never calculate, round, infer or correct a number. Use null for anything not printed.
- One entry per image. page: the number written before the image ("Page N:"), never the page number printed on the paper. An image showing two printed pages is still one entry: all rows of the left (or upper) page, then those of the other.
- List the transaction rows in printed order. Skip headers, footers, page notes and legends; skip the opening-balance line (B/F, brought forward) but report it as openingBalance (on the first page only). Skip every "Brought Forward", "Carried Forward", "Carried Over" and "Balance C/F" line on later pages: they repeat the running balance and are not transactions.
- Photos of passbooks may be tilted, rotated, shadowed or show two half-pages: read the rows in printed order and ignore anything outside the table. On a tilted photo a row's amount and balance can sit a little higher or lower than its date: the first row has the first balance, the second row the second, and so on. Only a line labelled as opening balance or B/F is one; a first balance without such a label belongs to the first row. Where one printing lies over another, report every row of both, in date order.
- date: copied as printed, day first, with its year (11-02-2026, 05 May 2025); never reorder day and month. description: the full narration, including wrapped lines. chequeNo: the cheque/reference number column if there is one.
- withdrawal and deposit: decide by the column the amount is printed in (or the Dr/Cr marker), never by how the balance moved. Plain positive numbers.
- balance: the running balance after the row. A balance printed Dr (overdrawn) is negative; Cr or unmarked is positive.
- pageTotals: the totals printed at the end of a page ("Page Total"), else null. printed: the statement's own opening balance, closing balance and grand total of withdrawals and deposits, only where printed, else null.
- creditCardStatement: true only for a credit card bill (minimum amount due, payment due date, credit limit), never for a bank account statement.
- Report every row on every page; never merge or skip rows.`;

// A phone photo uploaded as JPG/PNG/WEBP/HEIC is one page; only a PDF is rendered page by page.
async function renderStatementPages(buffer, rotate, longSide, maxPages, only) {
  const type = sniffType(buffer);
  return type && type !== "pdf" ? [await imageFileToJpeg(buffer, type, rotate, longSide)] : renderPdfPages(buffer, rotate, longSide, maxPages, true, only);
}

function aiError(code, message) {
  return Object.assign(new Error(message), { code });
}

// One Gemini call over a few page images. `pageNumbers` are the real page numbers of `images`.
async function readPages(provider, images, pageNumbers, usages) {
  const content = [{ type: "text", text: `Transcribe these statement pages (page numbers: ${pageNumbers.join(", ")}).` }];
  images.forEach((image, index) => {
    content.push({ type: "text", text: `Page ${pageNumbers[index]}:` });
    content.push({ type: "image", source: { type: "base64", media_type: image.mediaType, data: Buffer.from(image.data).toString("base64") } });
  });
  const { text, usage } = await provider.complete({ system: provider.name.startsWith("claude") ? `${SYSTEM} Return ONLY one JSON object with this JSON schema, no prose, no code fences: ${JSON.stringify(READ_SCHEMA)}` : SYSTEM, messages: [{ role: "user", content }], responseSchema: READ_SCHEMA, timeoutMs: AI_TIMEOUT_MS, retries: 1, thinking: process.env.BANK_AI_THINKING === "off" ? undefined : process.env.BANK_AI_THINKING || "low" }); // transcription needs no deep reasoning, and thinking tokens are the bulk of the bill
  usages.push(usage);
  let reply;
  try {
    reply = JSON.parse(text.replace(/^s*```(?:json)?|```s*$/g, ""));
  } catch {
    throw aiError("BANK_AI_BAD_JSON", "The AI reader returned an unreadable answer.");
  }
  // Trust the page numbers only when all are ones we sent (the model may give the printed ones); otherwise take its pages in order.
  const answered = reply.pages || [];
  const trusted = answered.every((page) => pageNumbers.includes(page.page));
  const pages = new Map();
  answered.forEach((entry, index) => {
    const page = trusted ? entry.page : pageNumbers[Math.min(index, pageNumbers.length - 1)];
    const first = pages.get(page);
    // Two entries for one page (a scan of two printed pages): the rows of both; neither's printed total covers them all.
    pages.set(page, first ? { page, rows: [...first.rows, ...(entry.rows || [])], pageTotals: null } : { page, rows: entry.rows || [], pageTotals: entry.pageTotals || null });
  });
  return { reply, pages: [...pages.values()] };
}

const money = (value) => (value === null || value === undefined || !Number.isFinite(Number(value)) ? null : roundMoney(Number(value)));

// The model copies the date and this reads it: asked for YYYY-MM-DD, it swapped day and month (11-02-2026 -> 2026-11-02).
function readDate(text) {
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(text || "") ? new Date(`${text}T00:00:00.000Z`) : null;
  if (iso) return Number.isNaN(iso.getTime()) ? null : iso;
  const [, day, month, year] = String(text || "").trim().match(/^(\d{1,2})[\s/.-]*(\d{1,2}|[A-Za-z]{3})[a-z]*[\s/.,'-]*(\d{4}|\d{2})(?!\d)/) || [];
  const date = day ? parseDate(`${day.padStart(2, "0")}-${month.padStart(2, "0")}-${year}`) : null;
  return date?.getUTCDate() === Number(day) && !(Number(month) > 12) ? date : null; // 31-02 or month 13 is a misread
}

function toRow(row, page) {
  return {
    date: readDate(row.date),
    particulars: String(row.description || "").replace(/\s+/g, " ").trim() || "",
    chequeNo: row.chequeNo || null,
    withdrawal: money(row.withdrawal),
    deposit: money(row.deposit),
    balance: money(row.balance),
    aiPage: page,
    ...(row.balanceCorrection ? { balanceCorrection: row.balanceCorrection } : {}), // a page read by OCR: the change must stay visible
  };
}

// Pages that fail their own check: a printed page total that the page's rows do not add up to, or a row whose
// balance does not follow from the previous row's (the previous row's page too when the break is at a page start).
function failingPages(rows, pageTotals, unread) {
  const failed = new Set();
  let breaks = 0;
  const sums = new Map();
  for (const row of rows) {
    const sum = sums.get(row.aiPage) || { withdrawal: 0, deposit: 0 };
    sum.withdrawal += row.withdrawal || 0;
    sum.deposit += row.deposit || 0;
    sums.set(row.aiPage, sum);
  }
  for (const [page, totals] of pageTotals) {
    const sum = sums.get(page) || { withdrawal: 0, deposit: 0 };
    for (const key of ["withdrawal", "deposit"]) {
      if (totals[key] !== null && Math.abs(roundMoney(sum[key]) - totals[key]) > TOLERANCE) failed.add(page);
    }
  }
  const dated = rows.filter((row) => row.date);
  const newestFirst = dated.length > 1 && dated[0].date > dated.at(-1).date;
  rows.forEach((row, index) => {
    const older = rows[newestFirst ? index + 1 : index - 1];
    if (!older || older.balance === null || row.balance === null) return;
    // An unread page lies between the two rows: the balance cannot follow, and neither page is to blame.
    if (unread.some((page) => page > Math.min(older.aiPage, row.aiPage) && page < Math.max(older.aiPage, row.aiPage))) return;
    const expected = roundMoney(older.balance - (row.withdrawal || 0) + (row.deposit || 0));
    if (Math.abs(expected - row.balance) > TOLERANCE) {
      breaks += 1;
      failed.add(row.aiPage);
      if (older.aiPage !== row.aiPage) failed.add(older.aiPage);
    }
  });
  return { failed, breaks };
}

// The model sometimes gives a later page's brought-forward line as the opening balance: it equals a row's balance and does
// not lead to the first row. Without it the opening balance is worked out from the first row.
function isBroughtForward(value, rows) {
  const equal = (left, right) => Math.abs(left - right) <= 0.005;
  const leadsTo = (row) => row?.balance != null && equal(row.balance + (row.withdrawal || 0) - (row.deposit || 0), value);
  return rows.some((row) => row.balance !== null && equal(row.balance, value)) && !leadsTo(rows[0]) && !leadsTo(rows.at(-1)); // last: newest first
}

function buildStatement(pageResults, meta, usages, model, unread = []) {
  // Pages in date order when every page has dated rows (a passbook photographed out of order still chains).
  const dateOf = (page) => { const days = pageResults.get(page).rows.map((row) => readDate(row.date)?.getTime()).filter(Number.isFinite).sort((a, b) => a - b); return days[Math.floor(days.length / 2)]; };
  const ordered = [...pageResults.keys()].sort((a, b) => a - b);
  // Pages with no dated rows (a cover page) do not block the date order; they keep their place at the front.
  if (ordered.filter((page) => dateOf(page) !== undefined).length > 1) ordered.sort((a, b) => (dateOf(a) ?? -Infinity) - (dateOf(b) ?? -Infinity) || a - b);
  const transactions = ordered.flatMap((page) => pageResults.get(page).rows.map((row) => toRow(row, page)));
  const pageTotals = new Map(
    ordered.filter((page) => pageResults.get(page).pageTotals).map((page) => [page, { withdrawal: money(pageResults.get(page).pageTotals.withdrawal), deposit: money(pageResults.get(page).pageTotals.deposit) }]),
  );
  const { failed, breaks } = failingPages(transactions, pageTotals, unread);
  for (const page of ordered) if (pageResults.get(page).missing) failed.add(page);
  const printed = meta.printed || {};
  const printedTotals = {
    source: "printed",
    withdrawal: money(printed.withdrawal),
    deposit: money(printed.deposit),
    closingBalance: money(printed.closingBalance),
    openingBalance: [meta.openingBalance, printed.openingBalance].map(money).find((value) => value !== null && !isBroughtForward(value, transactions)) ?? null,
  };
  const accountInfo = [["Bank", meta.bank], ["Account Name", meta.accountName], ["Account Number", meta.accountNumber], ["IFSC Code", meta.ifsc], ["Statement Period", meta.period]]
    .filter(([, value]) => value)
    .map(([label, value]) => ({ label, value }));
  const statement = {
    accountInfo,
    transactions,
    printedTotals,
    totals: {
      source: "calculated",
      withdrawal: roundMoney(transactions.reduce((sum, row) => sum + (row.withdrawal || 0), 0)),
      deposit: roundMoney(transactions.reduce((sum, row) => sum + (row.deposit || 0), 0)),
      closingBalance: transactions.findLast((row) => row.balance !== null)?.balance ?? null,
    },
    pageCount: ordered.length + unread.length,
    detectedFormat: "ai-gemini",
    ocrSourced: false,
    parsingErrors: [],
    reviewRows: [],
    ...(unread.length ? { unreadPages: unread } : {}),
    logs: [],
    aiAssisted: { model, pages: ordered.length, calls: usages.length, costInr: usages.some((u) => estimateCostInr(u) === null) ? null : roundMoney(usages.reduce((sum, u) => sum + estimateCostInr(u), 0)) },
  };
  statement.reconciliation = buildValidationReport(statement, []);
  statement.review = reviewStatus(statement);

  // Checks the shared validation does not make, so an AI read can never reach "ok" without one real check.
  const reasons = statement.review.reasons;
  const chainRows = transactions.filter((row) => row.balance !== null).length;
  if (statement.reconciliation.closingDifference === null && chainRows < 2) reasons.push("Nothing in the statement could verify the AI-read rows (no balances or printed totals).");
  if (unread.length) reasons.push(unreadReason(unread));
  if (failed.size) reasons.push(`Page total or running balance does not match on page(s) ${[...failed].sort((a, b) => a - b).join(", ")}.`);
  const empty = ordered.filter((page) => !pageResults.get(page).rows.length && !pageResults.get(page).missing);
  if (empty.length) reasons.push(`No transactions were read on page(s) ${empty.join(", ")} (a cover page, or too unclear).`);
  const undated = transactions.filter((row) => !row.date).length;
  if (undated) reasons.push(`${undated} row(s) have no readable date.`);
  statement.review.status = reasons.length ? "needs_review" : "ok";
  statement.review.aiAssisted = true;
  return { statement, failed, breaks };
}

const unreadReason = (pages) => `Page(s) ${pages.join(", ")} could not be read and are missing from the Excel; add them from the PDF.`;

function chunk(list, size) {
  const out = [];
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
  return out;
}

// -> an Excel-ready statement ({ ..., aiAssisted, review }) or null when the AI read nothing usable.
// provider / render are injectable so tests run on saved answers with no network.
// A call that fails (after its retry) costs only its own pages, never the ones already read. Those pages, the ones past
// maxPages and the ones the model skipped twice go to fillUnread(pages) -> Map(page -> rows) (OCR); what it cannot read
// either is named in the review reasons. Throws only when not one page could be read.
async function readStatementWithAi(filePath, { fillUnread, provider = bankReaders().provider, escalate = bankReaders().escalate, render = renderStatementPages, maxPages = aiMaxPages(), logs = [], onProgress } = {}) {
  onProgress?.({ stage: "ai" }); // the pages are being drawn: no count yet
  const file = await readFile(filePath);
  let images = await render(file, 0, pagePx(), maxPages);
  const pageCount = images.length;
  const usages = [];
  const pageResults = new Map();
  const meta = {};
  let escalated = [];
  const unread = new Set(Array.from({ length: (images.totalPages ?? pageCount) - pageCount }, (_, index) => pageCount + index + 1));
  const unreadList = () => [...unread].sort((a, b) => a - b);
  let lastError = null;

  const read = async (pageNumbers, reader = provider) => {
    let finished = 0;
    let failuresInARow = 0;
    const report = () => onProgress?.({ stage: "ai", page: finished, totalPages: pageNumbers.length });
    report();
    await mapWithConcurrency(chunk(pageNumbers, PAGES_PER_CALL), aiConcurrency(), async (group) => {
      let answer;
      try {
        // Gemini is down, not just slow once: do not make every remaining group wait for it.
        if (failuresInARow >= aiConcurrency()) throw lastError;
        answer = await readPages(reader, group.map((page) => images[page - 1]), group, usages);
        failuresInARow = 0;
      } catch (error) {
        if (error !== lastError) console.warn(`[bank-ai-fallback] page(s) ${group.join(", ")} not read: ${error?.code || error?.message}`);
        lastError = error;
        failuresInARow += 1;
        for (const page of group) if (!pageResults.has(page)) unread.add(page);
        return;
      }
      const { reply, pages } = answer;
      if (reply.creditCardStatement) throw aiError("CREDIT_CARD_STATEMENT", "This looks like a credit card statement. Use the Credit Card converter instead.");
      if (!group.includes(1)) reply.openingBalance = null; // calls finish in any order: the opening balance is page 1's
      for (const key of ["bank", "accountName", "accountNumber", "ifsc", "period", "openingBalance"]) if (meta[key] == null && reply[key] != null) meta[key] = reply[key];
      meta.printed = { ...meta.printed, ...Object.fromEntries(Object.entries(reply.printed || {}).filter(([, value]) => value !== null && value !== undefined)) };
      for (const page of pages) pageResults.set(page.page, page);
      // A page the model skipped is a failing page (re-read once), never silently dropped.
      for (const page of group) if (!pages.some((p) => p.page === page)) pageResults.set(page, { rows: [], pageTotals: null, missing: true });
      finished += group.length;
      report();
    });
  };

  let outcome;
  try {
    await read(Array.from({ length: pageCount }, (_, index) => index + 1));
    if (!pageResults.size) throw lastError;
    outcome = buildStatement(pageResults, meta, usages, provider.name, unreadList());
    const undated = (page) => pageResults.get(page).rows.filter((row) => !readDate(row.date)).length;
    const undatedRows = () => [...pageResults.keys()].reduce((sum, page) => sum + undated(page), 0);
    const undatedBefore = undatedRows();
    if (outcome.failed.size || undatedBefore) {
      // One re-read of just the failing pages, at full size; kept only if it leaves no more failing pages, broken balances or rows without a date than before.
      // Rows are replaced wholesale, never edited. A page with no rows may be the one that breaks its neighbours' balance.
      const before = new Map(pageResults);
      const first = outcome;
      escalated = [...pageResults.keys()].filter((page) => outcome.failed.has(page) || undated(page) || !pageResults.get(page).rows.length).sort((a, b) => a - b);
      images = await render(file, 0, FULL_PAGE_PX, maxPages, escalated);
      await read(escalated, escalate ?? provider);
      outcome = buildStatement(pageResults, meta, usages, provider.name, unreadList());
      if ((outcome.failed.size - first.failed.size || outcome.breaks - first.breaks || undatedRows() - undatedBefore) > 0) {
        pageResults.clear();
        for (const [page, value] of before) pageResults.set(page, value);
        outcome = buildStatement(pageResults, meta, usages, provider.name, unreadList());
      }
    }
    for (const [page, result] of [...pageResults]) {
      if (!result.missing) continue;
      pageResults.delete(page);
      unread.add(page);
    }
    if (unread.size) {
      const ocr = (await fillUnread?.(unreadList())) ?? new Map();
      for (const [page, rows] of ocr) {
        pageResults.set(page, { rows, pageTotals: null });
        unread.delete(page);
      }
      outcome = buildStatement(pageResults, meta, usages, provider.name, unreadList());
      outcome.statement.unreadPages = unreadList();
      if (ocr.size) outcome.statement.logs.push({ level: "info", stage: "ai", message: `Page(s) ${[...ocr.keys()].join(", ")} were read by OCR, not by the AI reader.` });
    }
  } finally {
    // Counts and money only, never statement contents.
    if (usages.length) {
      const check = outcome ? (outcome.failed.size ? `failing page(s) ${[...outcome.failed].join(",")}` : outcome.statement.review.status) : "not checked";
      const line = usageLine(`AI-assisted bank statement read (${pageCount} page(s)), reader ${provider.name}, sent again at full size${escalate ? ` to ${escalate.name}` : ""}: ${escalated.length ? `page(s) ${escalated.join(",")}` : "none"}, validator: ${check}`, usages);
      console.log(`[bank-ai-fallback] ${line}`);
      logs.push({ level: "info", stage: "ai", message: line });
    }
  }

  const { statement } = outcome;
  if (statement.transactions.length === 0) return null;
  statement.logs.push({ level: "info", stage: "ai", message: `AI-assisted: ${statement.aiAssisted.pages} page(s), ${statement.aiAssisted.calls} call(s).` });
  return statement;
}

export { aiFallbackEnabled, aiMaxPages, bankReaders, readStatementWithAi, unreadReason };
