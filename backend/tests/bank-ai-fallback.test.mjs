import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts } from "pdf-lib";

import { convertPdfToExcelBuffer, keptPages, pagesForAi } from "../src/parsers/converter.js";
import { extractScannedFile } from "../src/parsers/ocrExtractor.js";
import { readStatementWithAi } from "../src/parsers/bankAiFallback.js";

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
  const provider = fakeProvider(saved("read-page1-only.json"), saved("read-ok.json"));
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
  const usedLocalOcr = () => warnings.some((line) => line.includes("falling back to local OCR"));

  const progress = [];
  const { statement } = await convertPdfToExcelBuffer(path, { scanned: true, onProgress: (p) => progress.push(p), ai: { enabled: true, provider: fakeProvider(saved("read-ok.json")), render } });
  assert.deepEqual(progress, [{ stage: "ai" }, { stage: "ai", page: 0, totalPages: 2 }, { stage: "ai", page: 2, totalPages: 2 }]); // the loading bar
  assert.equal(statement.review.status, "ok");
  assert.equal(statement.aiAssisted.calls, 1);
  assert.equal(ocr.mock.callCount(), 0, "OCR was called for a file Gemini reads");

  const broken = { name: "fake", complete: async () => { throw new Error("Gemini is down"); } };
  await convertPdfToExcelBuffer(path, { scanned: true, ai: { enabled: true, provider: broken, render } }).catch((error) => assert.notEqual(error.code, "OCR_SERVICE_FAILED"));
  assert.equal(usedLocalOcr(), true);
});

test("OCR time budget: pages already read are kept, the rest are listed for Gemini", async (t) => {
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
  const result = await extractScannedFile(path, "", { budgetMs: 1500, localFallback: false });
  assert.ok(Date.now() - from < 5000);
  assert.equal(result.pageCount, 6);
  assert.deepEqual(result.pages.map((page) => page.pageNumber), [1, 2]);
  assert.deepEqual(result.skippedPages.map((page) => page.pageNumber).sort(), [3, 4, 5, 6]);
});

test("kept OCR pages: only pages whose rows are placed and unchanged; Gemini gets all the others", () => {
  const row = (balance, extra) => ({ date: new Date("2025-05-01T00:00:00Z"), particulars: "x", withdrawal: 10, deposit: null, balance, ...extra });
  const transactions = [row(1100), row(1090), row(1080, { balanceCorrection: "printed debit 1.00 changed" })];
  const lines = [{ pageNumber: 1, text: "a 1,100.00" }, { pageNumber: 1, text: "b 1,090.00" }, { pageNumber: 3, text: "c 1,080.00" }];
  const kept = keptPages({ transactions }, lines);
  assert.deepEqual([...kept.keys()], [1]);
  const { pages, known } = pagesForAi({ unreadPages: [2, 4], keptPages: kept, pageCount: 4 });
  assert.deepEqual(pages, [2, 3, 4]);
  assert.equal(known.get(1).length, 2);
});
