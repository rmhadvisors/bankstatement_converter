import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts } from "pdf-lib";

import { convertPdfToExcelBuffer, parseRead, rowsByPage } from "../src/parsers/converter.js";
import { extractScannedFile } from "../src/parsers/ocrExtractor.js";
import { readStatementWithAi } from "../src/parsers/bankAiFallback.js";
import { buildValidationReport, reviewStatus } from "../src/parsers/validation.js";

// Saved Gemini answers (fixtures/ai/*.json): no network, no key. A 2-page demo statement, opening 1,000.00.
const here = dirname(fileURLToPath(import.meta.url));
const saved = (name) => readFileSync(join(here, "fixtures", "ai", name), "utf8");
const usage = { model: "gemini-3.8-flash", requestedModel: "gemini-3.8-flash", inputTokens: 1000, outputTokens: 500 };

// A provider that answers with the saved texts in order and counts calls; running out of answers fails the test.
function fakeProvider(...answers) {
  const provider = {
    name: "fake",
    calls: 0,
    async complete() {
      assert.ok(provider.calls < answers.length, "unexpected extra Gemini call");
      return { text: answers[provider.calls++], usage };
    },
  };
  return provider;
}
const render = async () => [0, 1].map(() => ({ mediaType: "image/jpeg", data: Buffer.from("x") }));
const pdf = (name) => join(here, "fixtures", name);

// A readable text layer no parser knows -> UNSUPPORTED_LAYOUT (a thrown failure, never OCR).
async function unsupportedPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage().drawText("not a bank statement layout ".repeat(20).match(/.{1,60}/g).join("\n"), { x: 20, y: 700, size: 8, font, lineHeight: 10 });
  const path = join(mkdtempSync(join(tmpdir(), "ai-fallback-")), "unsupported.pdf");
  writeFileSync(path, await doc.save());
  return path;
}

test("AI read that reconciles is ok, AI-assisted, one call for the whole file", async () => {
  const provider = fakeProvider(saved("read-ok.json"));
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider, render });
  assert.equal(provider.calls, 1);
  assert.equal(statement.review.status, "ok");
  assert.equal(statement.transactions.length, 4);
  assert.deepEqual(statement.aiAssisted, { model: "fake", pages: 2, calls: 1, costInr: Math.round(((1000 * 0.75 + 500 * 3.75) / 1e6) * 88 * 100) / 100 });
  assert.equal(statement.reconciliation.openingBalance, 1000);
  assert.equal(statement.reconciliation.closingDifference, 0);
});

test("a misread page is re-read once; the fixed page then reconciles", async () => {
  const provider = fakeProvider(saved("read-misread.json"), saved("read-ok.json"));
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider, render });
  assert.equal(provider.calls, 2);
  assert.equal(statement.review.status, "ok");
  assert.equal(statement.transactions[2].balance, 1200);
});

test("pages go out small; only the failing ones are sent again, at full size", async (t) => {
  t.after(() => delete process.env.BANK_AI_IMAGE_PX);
  const asked = [];
  const sized = async (_file, _rotate, longSide, _max, only) => (asked.push([longSide, only]), render());
  await readStatementWithAi(pdf("bob-502.pdf"), { provider: fakeProvider(saved("read-misread.json"), saved("read-ok.json")), render: sized });
  process.env.BANK_AI_IMAGE_PX = "1200";
  await readStatementWithAi(pdf("bob-502.pdf"), { provider: fakeProvider(saved("read-ok.json")), render: sized });
  assert.deepEqual(asked, [[1600, undefined], [3000, [1, 2]], [1200, undefined]]);

  const { renderPdfPages } = await import("../src/invoice/images.js");
  const pages = await renderPdfPages(readFileSync(pdf("bob-502.pdf")), 0, 400, 60, true, [2]);
  assert.deepEqual(Object.keys(pages), ["1", "totalPages"]); // page 2, at its own place
  assert.equal(Math.max(pages[1].width, pages[1].height), 400);
});

test("still wrong after the one re-read: needs_review, numbers exactly as read, no third call", async () => {
  const provider = fakeProvider(saved("read-misread.json"), saved("read-misread.json"));
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider, render });
  assert.equal(provider.calls, 2);
  assert.equal(statement.review.status, "needs_review");
  assert.equal(statement.transactions[2].balance, 1020, "a number was changed to make a check pass");
  assert.ok(statement.review.reasons.some((reason) => /page\(s\) 1, 2/.test(reason)));
});

test("fallback gating: a failing file is read by AI and the Excel GRAND TOTAL is computed", async () => {
  const provider = fakeProvider(saved("read-ok.json"));
  const { buffer, statement } = await convertPdfToExcelBuffer(await unsupportedPdf(), { ai: { enabled: true, provider, render } });
  assert.equal(statement.aiAssisted.calls, 1);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const rows = [];
  workbook.worksheets[0].eachRow((row) => rows.push(row.values.slice(1)));
  const total = rows.at(-1);
  assert.equal(total[2], "GRAND TOTAL");
  assert.deepEqual([total[6], total[7], total[8]], [300, 510.5, 1210.5]);
  assert.equal(rows[1][2], "Opening Balance");
});

test("fallback gating: off by default, and never used when the normal result is ok", async () => {
  const unsupported = await unsupportedPdf();
  const provider = fakeProvider(); // any call fails
  await assert.rejects(convertPdfToExcelBuffer(unsupported, { ai: { enabled: false, provider, render } }), { code: "UNSUPPORTED_LAYOUT" });
  const { statement } = await convertPdfToExcelBuffer(pdf("bob-502.pdf"), { ai: { enabled: true, provider, render } });
  assert.equal(statement.review.status, "ok");
  assert.equal(statement.aiAssisted, undefined);
});

test("failing file whose AI read does not reconcile comes back needs_review, never ok", async () => {
  const provider = fakeProvider(saved("read-misread.json"), saved("read-misread.json"));
  const { statement } = await convertPdfToExcelBuffer(await unsupportedPdf(), { ai: { enabled: true, provider, render } });
  assert.equal(statement.review.status, "needs_review"); // there was no normal result to keep
  assert.equal(statement.aiAssisted.pages, 2);
});

test("a page the model skipped is re-read, not dropped", async () => {
  const provider = fakeProvider(saved("read-page1-only.json"), JSON.stringify({ pages: JSON.parse(saved("read-ok.json")).pages.filter((page) => page.page === 2) }));
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider, render });
  assert.equal(provider.calls, 2);
  assert.equal(statement.transactions.length, 4);
  assert.equal(statement.review.status, "ok");
});

// A phone photo uploaded as a plain JPG (not wrapped in a PDF) must reach the AI reader as one page image.
test("AI fallback reads a JPG photo upload as one page", async () => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const canvas = createCanvas(60, 60);
  const path = join(mkdtempSync(join(tmpdir(), "ai-photo-")), "photo.jpg");
  writeFileSync(path, await canvas.encode("jpeg"));
  const provider = fakeProvider(saved("read-page1-only.json"));
  const statement = await readStatementWithAi(path, { provider });
  assert.equal(provider.calls, 1);
  assert.ok(statement.transactions.length > 0);
});

// Several photos of one statement become one PDF with a page each, in the order given.
test("imagesToPdf: N photos -> N pages; a PDF among them is refused", async () => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const { imagesToPdf } = await import("../src/invoice/images.js");
  const photo = (w) => createCanvas(w, 80).encode("jpeg");
  const merged = await imagesToPdf([await photo(60), await photo(70), await photo(80)]);
  assert.equal((await PDFDocument.load(merged)).getPageCount(), 3);
  await assert.rejects(async () => imagesToPdf([await photo(60), Buffer.from("%PDF-1.4")]), /photos only/);
});

// Escalation: the primary model misreads a page, only that page goes to the second model, the second answer is kept.
test("escalate model re-reads only the failing pages", async () => {
  const primary = fakeProvider(saved("read-misread.json"));
  const escalate = fakeProvider(saved("read-ok.json"));
  const statement = await readStatementWithAi(pdf("bccb-passbook-photos.pdf"), { provider: primary, escalate, render });
  assert.equal(primary.calls, 1);
  assert.equal(escalate.calls, 1);
  assert.equal(statement.review.status, "ok");
});

// No text layer: Gemini reads the page images at once, without OCR; OCR only runs if Gemini fails.
test("a scan goes straight to Gemini, OCR only if Gemini fails", async (t) => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const { imagesToPdf } = await import("../src/invoice/images.js");
  const path = join(mkdtempSync(join(tmpdir(), "ocr-down-")), "scan.pdf");
  writeFileSync(path, await imagesToPdf([await createCanvas(600, 800).encode("jpeg")]));
  const key = process.env.OCR_SPACE_API_KEY;
  process.env.OCR_SPACE_API_KEY = "test";
  t.after(() => (key === undefined ? delete process.env.OCR_SPACE_API_KEY : (process.env.OCR_SPACE_API_KEY = key)));
  const ocr = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 403 }));
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const usedLocalOcr = () => warnings.some((line) => line.includes("reading them locally"));

  const progress = [];
  const { statement } = await convertPdfToExcelBuffer(path, { scanned: true, onProgress: (p) => progress.push(p), ai: { enabled: true, provider: fakeProvider(saved("read-ok.json")), render } });
  assert.deepEqual(progress, [{ stage: "ai" }, { stage: "ai", page: 0, totalPages: 2 }, { stage: "ai", page: 2, totalPages: 2 }]); // the loading bar
  assert.equal(statement.review.status, "ok");
  assert.equal(statement.aiAssisted.calls, 1);
  assert.equal(ocr.mock.callCount(), 0, "OCR was called for a file Gemini reads");

  const broken = { name: "fake", complete: async () => { throw new Error("Gemini is down"); } };
  await convertPdfToExcelBuffer(path, { scanned: true, ai: { enabled: true, provider: broken, render } }).catch((error) => {
    assert.equal(error.code, "READERS_UNAVAILABLE");
    assert.doesNotMatch(error.message, /Gemini|OCR|403|status/);
  });
  assert.equal(usedLocalOcr(), true);
});

test("OCR time budget: pages already read are kept", async (t) => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 6; i++) doc.addPage();
  const path = join(mkdtempSync(join(tmpdir(), "ocr-budget-")), "scan.pdf");
  writeFileSync(path, await doc.save());
  const key = process.env.OCR_SPACE_API_KEY;
  process.env.OCR_SPACE_API_KEY = "test";
  t.after(() => (key === undefined ? delete process.env.OCR_SPACE_API_KEY : (process.env.OCR_SPACE_API_KEY = key)));
  let calls = 0;
  // Two pages answer, every later request hangs until it is aborted.
  t.mock.method(globalThis, "fetch", (_, { signal }) => (calls += 1) <= 2
    ? Promise.resolve(Response.json({ ParsedResults: [{ ParsedText: "01-05-2025 ROW 10.00 110.00" }] }))
    : new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const from = Date.now();
  const result = await extractScannedFile(path, "", { budgetMs: 600 });
  assert.ok(Date.now() - from < 20_000, "the hanging pages were waited for");
  assert.equal(result.pageCount, 6);
  assert.deepEqual(result.lines.filter((line) => line.text.includes("110.00")).map((line) => line.pageNumber), [1, 2]);
});

// One deposit of 10 per page, balance 100 + 10 x page. failing(pages) -> true makes that call time out.
const perPage = (page) => ({ date: `2025-05-${String(page).padStart(2, "0")}`, description: `row ${page}`, chequeNo: null, withdrawal: null, deposit: 10, balance: 100 + 10 * page });
const pagesProvider = (failing) => {
  const provider = {
    name: "fake",
    asked: [],
    async complete({ messages }) {
      const pages = messages[0].content[0].text.match(/page numbers: ([\d, ]+)/)[1].split(", ").map(Number);
      provider.asked.push(pages);
      if (failing(pages)) throw Object.assign(new Error("Gemini did not finish within 120 s."), { code: "INVOICE_LLM_TIMEOUT" });
      return { text: JSON.stringify({ openingBalance: 100, pages: pages.map((page) => ({ page, rows: [perPage(page)] })) }), usage };
    },
  };
  return provider;
};
const renderPages = (count, totalPages = count) => async () => Object.assign(Array.from({ length: count }, () => ({ mediaType: "image/jpeg", data: Buffer.from("x") })), { totalPages });

test("dates are read day first from what is printed; a date that does not exist stays empty", async () => {
  const printed = ["11-02-2026", "5/2/26", "05 May 2025", "01-Apr-2025", "05 May 2025 06:03 PM", "2026-02-11", "13-13-2026", "31-02-2026", ""];
  const provider = fakeProvider(...Array(2).fill(JSON.stringify({ pages: [{ page: 1, rows: printed.map((date) => ({ ...perPage(1), date, balance: null })) }] })));
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider, render: renderPages(1) });
  assert.deepEqual(statement.transactions.map((row) => row.date?.toISOString().slice(0, 10) ?? null), ["2026-02-11", "2026-02-05", "2025-05-05", "2025-04-01", "2025-05-05", "2026-02-11", null, null, null]);
  assert.equal(provider.calls, 2); // a page with unreadable dates is sent again
});

test("a scan showing two printed pages loses no rows, whatever page numbers the model gives them", async () => {
  for (const numbers of [[1, 2, 3, 4], [1, 1, 2, 2]]) {
    const provider = fakeProvider(JSON.stringify({ openingBalance: 100, pages: numbers.map((page, index) => ({ page, rows: [perPage(index + 1)] })) }));
    const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider, render });
    assert.deepEqual(statement.transactions.map((row) => row.balance), [1, 2, 3, 4].map((n) => perPage(n).balance));
    assert.equal(statement.review.status, "ok");
  }
});

test("a Gemini call that fails costs only its own pages: OCR reads those, the rest is kept", async () => {
  let wanted;
  const fillUnread = async (pages) => ((wanted = pages), new Map(pages.map((page) => [page, [perPage(page)]])));
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider: pagesProvider((pages) => pages.includes(5)), render: renderPages(12), fillUnread });
  assert.deepEqual(wanted, [4, 5, 6]);
  assert.equal(statement.transactions.length, 12);
  assert.equal(statement.review.status, "ok");
});

test("a later page's brought-forward line is never the opening balance", async () => {
  let fromPage1;
  const provider = { name: "fake", complete: async ({ messages }) => {
    const pages = messages[0].content[0].text.match(/page numbers: ([\d, ]+)/)[1].split(", ").map(Number);
    if (pages.includes(1)) await new Promise((resolve) => setTimeout(resolve, 30));
    const given = pages.includes(1) ? fromPage1 : perPage(3).balance;
    return { text: JSON.stringify({ openingBalance: given, printed: { openingBalance: given }, pages: pages.map((page) => ({ page, rows: [perPage(page)] })) }), usage };
  } };
  for (fromPage1 of [100, null, perPage(2).balance]) {
    const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider, render: renderPages(6) });
    assert.equal(statement.reconciliation.openingBalance, 100);
    assert.equal(statement.review.status, "ok");
  }
  fromPage1 = 150; // a first row is missing or misread: never hidden
  assert.equal((await readStatementWithAi(pdf("bob-502.pdf"), { provider, render: renderPages(6) })).review.status, "needs_review");
});

test("pages neither Gemini nor OCR could read: NEEDS REVIEW with everything that was read", async () => {
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider: pagesProvider((pages) => pages.includes(5)), render: renderPages(12), fillUnread: async () => new Map([[4, [perPage(4)]]]) });
  assert.deepEqual(statement.transactions.map((row) => row.aiPage), [1, 2, 3, 4, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(statement.unreadPages, [5, 6]);
  assert.equal(statement.review.status, "needs_review");
  assert.ok(statement.review.reasons.some((reason) => reason.startsWith("Page(s) 5, 6 could not be read")));
});

test("a scan over the page limit: Gemini reads up to the limit, OCR the rest", async () => {
  let wanted;
  const fillUnread = async (pages) => ((wanted = pages), new Map(pages.map((page) => [page, [perPage(page)]])));
  const statement = await readStatementWithAi(pdf("bob-502.pdf"), { provider: pagesProvider(() => false), render: renderPages(6, 9), fillUnread });
  assert.deepEqual(wanted, [7, 8, 9]);
  assert.equal(statement.transactions.length, 9);
  assert.equal(statement.review.status, "ok");
});

test("Gemini down: the remaining calls are not made one by one", async () => {
  const provider = pagesProvider(() => true);
  await assert.rejects(readStatementWithAi(pdf("bob-502.pdf"), { provider, render: renderPages(60) }), { code: "INVOICE_LLM_TIMEOUT" });
  assert.ok(provider.asked.length <= 7, `${provider.asked.length} calls`); // 4 at once, at most 3 more before all 4 had failed
});

test("an encrypted scan is never split for OCR.space, and the time budget applies to it", async (t) => {
  const ocr = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 403 }));
  const read = await extractScannedFile(pdf("bob-502.pdf"), "", { budgetMs: 60_000, pages: [1, 2, 3] });
  assert.equal(ocr.mock.callCount(), 0);
  assert.deepEqual(read.pages.map((page) => page.pageNumber), [1, 2, 3]);
  await assert.rejects(extractScannedFile(pdf("bob-502.pdf"), "", { budgetMs: 1 }), { code: "OCR_SERVICE_FAILED" });
});

test("rows read around a gap keep their printed amounts and their page", () => {
  const line = (pageNumber, text) => ({ pageNumber, text, items: [] });
  const header = "Date Particulars Debit Credit Balance";
  const lines = [line(1, header), line(1, "01-05-2025 ONE 10.00 90.00"), line(1, "02-05-2025 TWO 10.00 80.00"), line(4, header), line(4, "09-05-2025 NINE 5.00 500.00"), line(4, "10-05-2025 TEN 5.00 495.00")];
  const pages = [1, 4].map((pageNumber) => ({ pageNumber, lines: lines.filter((entry) => entry.pageNumber === pageNumber) }));
  const statement = parseRead({ source: "ocr", pageCount: 4, lines, pages, text: "", skippedPages: [{ pageNumber: 2 }, { pageNumber: 3 }] });
  assert.deepEqual(statement.transactions.map((row) => row.withdrawal ?? row.deposit), [10, 10, 5, 5]);
  assert.deepEqual([...rowsByPage(statement, lines)].map(([page, rows]) => [page, rows.length]), [[1, 2], [4, 2]]);
});

test("Gemini requests of all users share one limit; a timed-out try is repeated once", async (t) => {
  const { geminiProvider } = await import("../src/invoice/gemini.js");
  const saved = { ...process.env };
  t.after(() => (process.env = saved));
  for (const name of ["GOOGLE_GENAI_USE_VERTEXAI", "GEMINI_MAX_CONCURRENT"]) delete process.env[name];
  const answer = () => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "{}" }] } }] });
  const ask = { system: "s", messages: [{ role: "user", content: "x" }] };
  let active = 0;
  let peak = 0;
  let release;
  const sixRunning = new Promise((resolve) => (release = resolve));
  const fetchImpl = async () => {
    peak = Math.max(peak, ++active);
    if (active === 6) setImmediate(release); // anything over the limit would have started by then
    await sixRunning;
    active--;
    return answer();
  };
  await Promise.all(Array.from({ length: 20 }, () => geminiProvider({ apiKey: "k", fetchImpl }).complete(ask)));
  assert.equal(peak, 6);

  let tries = 0;
  const hangsOnce = (_, { signal }) => ((tries += 1) === 1 ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) : Promise.resolve(answer()));
  await geminiProvider({ apiKey: "k", fetchImpl: hangsOnce }).complete({ ...ask, timeoutMs: 20, retries: 1 });
  assert.equal(tries, 2);
});
test("the Gemini time limit starts after the upload; an upload that stands still times out", async (t) => {
  const { createServer } = await import("node:http");
  const { fetchInPieces, geminiProvider } = await import("../src/invoice/gemini.js");
  const vertex = process.env.GOOGLE_GENAI_USE_VERTEXAI;
  delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
  let received;
  const server = createServer((request, response) => {
    received = "";
    request.on("data", (piece) => {
      received += piece;
      request.pause();
      setTimeout(() => request.resume(), 20); // a slow line
    });
    request.on("end", () => response.end(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "{}" }] } }] })));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    if (vertex !== undefined) process.env.GOOGLE_GENAI_USE_VERTEXAI = vertex;
  });
  const content = "x".repeat(8_000_000);
  const started = Date.now();
  const fetchImpl = (_url, init) => fetchInPieces(`http://127.0.0.1:${server.address().port}`, init);
  await geminiProvider({ apiKey: "k", fetchImpl }).complete({ system: "s", messages: [{ role: "user", content }], timeoutMs: 1500, retries: 0 });
  assert.ok(Date.now() - started > 1500, "the upload was meant to take longer than the time limit");
  assert.equal(JSON.parse(received).contents[0].parts[0].text.length, content.length);

  const stuck = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  await assert.rejects(geminiProvider({ apiKey: "k", fetchImpl: stuck }).complete({ system: "s", messages: [{ role: "user", content: "x" }], timeoutMs: 20, retries: 0 }), { code: "INVOICE_LLM_TIMEOUT" });
});

// The Bassein passbook as Gemini reads it (amounts, dates and balances only): 40 of its 41 rows. The 0.70 SMS charge of
// 01-01-2026 is printed under the page heading and is missed, and the two NEFT rows after it come in the wrong order.
const passbook = (page, opening, lines) => {
  let balance = opening;
  return lines.map(([date, amount]) => ({ page, date, description: amount < 0 ? "CHARGE" : "CREDIT", chequeNo: null, withdrawal: amount < 0 ? -amount : null, deposit: amount > 0 ? amount : null, balance: (balance = Math.round((balance + amount) * 100) / 100) }));
};
const basseinPages = () => {
  const page4 = passbook(4, 224736.13, [["01/01/2026", -0.13], ["01/01/2026", 1326], ["07/01/2026", 23385], ["07/02/2026", 23385], ["09/03/2026", 23385], ["01/04/2026", -0.6], ["01/04/2026", -0.11], ["01/04/2026", 1815], ["08/04/2026", 23385], ["06/05/2026", 23385], ["07/06/2026", 23385], ["01/07/2026", -0.4], ["01/07/2026", -0.07], ["01/07/2026", 2332]]);
  [page4[2], page4[3]] = [page4[3], page4[2]];
  return [
    passbook(2, 194916.03, [["01/01/2025", -10], ["01/01/2025", -1.8], ["01/01/2025", 1139], ["04/01/2025", 19133], ["03/02/2025", 19133], ["03/03/2025", 19133], ["25/03/2025", -250000], ["01/04/2025", -10], ["01/04/2025", -1.8], ["01/04/2025", 1578], ["04/04/2025", 19133], ["02/05/2025", 21259]]),
    passbook(3, 45400.43, [["03/06/2025", 21259], ["01/07/2025", -10], ["01/07/2025", -1.8], ["01/07/2025", 330], ["03/07/2025", 21259], ["06/08/2025", 21259], ["09/09/2025", 21259], ["01/10/2025", -10], ["01/10/2025", -1.8], ["01/10/2025", 755], ["09/10/2025", 21259], ["20/10/2025", 25210], ["07/11/2025", 23385], ["07/12/2025", 23385]]),
    page4,
  ].map((rows) => ({ page: rows[0].page, rows }));
};

test("a gap in the balances suggests the missing row on the Review sheet and changes nothing (Bassein passbook)", async () => {
  const answer = JSON.stringify({ openingBalance: 194916.03, pages: [{ page: 1, rows: [] }, ...basseinPages()] });
  const provider = { name: "fake", complete: async ({ messages }) => {
    const asked = messages[0].content[0].text.match(/page numbers: ([\d, ]+)/)[1].split(", ").map(Number);
    return { text: JSON.stringify({ ...JSON.parse(answer), pages: JSON.parse(answer).pages.filter((page) => asked.includes(page.page)) }), usage };
  } };
  const { buffer, statement } = await convertPdfToExcelBuffer(await unsupportedPdf(), { ai: { enabled: true, provider, render: renderPages(4) } });
  assert.equal(statement.review.status, "needs_review");
  assert.equal(statement.transactions.length, 40, "a row was added");
  assert.deepEqual(statement.transactions.map((row) => row.balance), basseinPages().flatMap((page) => page.rows.map((row) => row.balance)));
  assert.equal(statement.transactions.at(-1).balance, 370517.82);
  // The swapped NEFT rows break the balance too, but cancel out: nothing is missing there.
  assert.deepEqual(statement.review.suggestions, ['Possible missing row between 07-12-2025 "CREDIT" (balance 2,24,736.83) and 01-01-2026 "CHARGE" (balance 2,24,736.00): amount 0.70 (withdrawal). Suggestion only, nothing was added; check the PDF.']);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = [];
  workbook.getWorksheet("Review Required").eachRow((row) => sheet.push(row.getCell(1).value));
  assert.ok(sheet.some((line) => line.includes("amount 0.70 (withdrawal)")), sheet.join("\n"));
});

test("missing-row suggestion: direction, newest-first statements, misread balance, unread page", () => {
  const row = (day, withdrawal, deposit, balance, aiPage) => ({ date: new Date(Date.UTC(2025, 4, day)), particulars: `R${day}`, withdrawal, deposit, balance, aiPage });
  const suggestions = (transactions, extra = {}) => {
    const statement = { transactions, logs: [], ...extra };
    statement.reconciliation = buildValidationReport(statement, []);
    return (reviewStatus(statement).suggestions ?? []).map((text) => text.replace(/ "R\d+" \(balance [^)]*\)/g, "").split(". ")[0]);
  };
  const gap = [row(1, 10, null, 90), row(2, 10, null, 130), row(3, 5, null, 125)]; // a deposit of 50 is missing
  const expected = ["Possible missing row between 01-05-2025 and 02-05-2025: amount 50.00 (deposit)"];
  assert.deepEqual(suggestions(gap), expected);
  assert.deepEqual(suggestions([...gap].reverse()), expected);
  assert.deepEqual(suggestions([row(1, 10, null, 90), row(2, 10, null, 88), row(3, 5, null, 75)]), []); // 88 is a misread 80
  assert.deepEqual(suggestions([row(1, 10, null, 90, 1), row(2, 10, null, 30, 3)], { unreadPages: [2] }), []);
  assert.deepEqual(suggestions([row(1, 10, null, 90), row(2, 10, null, 80)]), []);
  // Balances read one line off from day 2 on (true ones: 88, 188, 183, 163): no row is missing.
  assert.deepEqual(suggestions([row(1, 10, null, 90), row(2, 2, null, 188), row(3, null, 100, 183), row(4, 5, null, 163), row(5, 20, null, 163)]), []);
});
