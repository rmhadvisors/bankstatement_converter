import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildCardStatement, convertCreditCardStatement } from "../../src/creditcard/ccConverter.js";
import { writeStatementPdf } from "../fixtures/creditcard/synthetic-statements.mjs";

// Every page of every PDF is read: no end marker or terms text stops or skips reading. Real text PDFs
// (built with pdf-lib, read through pdf.js) so the whole pipeline runs.
const dir = mkdtempSync(join(tmpdir(), "cc-every-page-"));
const money = (value) => value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pad = (n) => String(n).padStart(2, "0");

// One month: summary block, table header, rows. rows: [day, description, amount, "Cr"?]
function statementPage(month, open, rows) {
  const due = rows.reduce((sum, [, , amount, cr]) => sum + (cr ? -amount : amount), open);
  return {
    due,
    lines: [
      "SYNTH BANK Credit Card Statement",
      "Card No: 4375 XXXX XXXX 1234",
      `Statement Date 13/${pad(month)}/2026 Payment Due Date 02/${pad(month + 1)}/2026`,
      `Total Amount Due ${money(due)}`,
      "Minimum Amount Due 100.00",
      "Credit Limit 1,00,000.00",
      `Previous Balance ${money(open)}`,
      "Date Transaction Description Amount (in Rs.)",
      ...rows.map(([day, text, amount, cr]) => `${pad(day)}/${pad(month)}/2026 ${text} ${money(amount)}${cr ? " Cr" : ""}`),
    ],
  };
}
const onPage = (pageNumber, texts) => texts.map((text) => ({ text, pageNumber }));
const readPdf = async (name, lines) => {
  const file = join(dir, name);
  await writeStatementPdf(lines, file);
  return convertCreditCardStatement(file);
};
const assertAllPagesRead = (statement, pages) => {
  assert.equal(statement.pageReport.length, pages);
  assert.ok(statement.pageReport.every((entry) => entry.kind === "transactions"), JSON.stringify(statement.pageReport));
  assert.deepEqual(statement.review.reasons, []);
  assert.equal(statement.reconciliation.status, "OK", statement.reconciliation.warnings.join(" "));
};

test("merged PDF with 7 monthly statements: every statement's rows are read", async () => {
  let open = 1000;
  const lines = [];
  for (let month = 1; month <= 7; month += 1) {
    const page = statementPage(month, open, [[5, `SHOP MONTH ${month}`, 100 * month], [20, "PAYMENT RECEIVED", 50, "Cr"]]);
    lines.push(...onPage(month, [...page.lines, "**** End of Statement ****", "Terms and Conditions apply. Late payment fee 500.00"]));
    open = page.due;
  }
  const statement = await readPdf("merged-7.pdf", lines);
  assert.equal(statement.statementCount, 7);
  assert.equal(statement.transactions.length, 14);
  assert.equal(statement.summary.previousBalance, 1000);
  assert.equal(statement.summary.totalAmountDue, open);
  assertAllPagesRead(statement, 7);
});

test("merged PDF with a month missing: the gap is warned about", async () => {
  const jan = statementPage(1, 1000, [[5, "SHOP JAN", 100]]);
  const mar = statementPage(3, 1500, [[5, "SHOP MAR", 100]]);
  const statement = await readPdf("merged-gap.pdf", [...onPage(1, jan.lines), ...onPage(2, mar.lines)]);
  assert.equal(statement.transactions.length, 2);
  const warnings = statement.reconciliation.warnings.join(" ");
  assert.match(warnings, /statement may be missing/);
  assert.match(warnings, /a month appears to be missing/);
});

test("end marker in the middle of the file: rows after it are read", async () => {
  const page = statementPage(4, 1000, [[1, "SHOP ONE", 100], [2, "SHOP TWO", 200], [3, "SHOP THREE", 300], [4, "SHOP FOUR", 400], [5, "SHOP FIVE", 500]]);
  const [head, rows] = [page.lines.slice(0, 8), page.lines.slice(8)];
  const lines = [
    ...onPage(1, [...head, ...rows.slice(0, 2), "**** End of Statement ****", ...rows.slice(2, 3)]),
    ...onPage(2, ["Date Transaction Description Amount (in Rs.)", ...rows.slice(3)]),
  ];
  const statement = await readPdf("end-marker-middle.pdf", lines);
  assert.deepEqual(statement.transactions.map((row) => row.description), ["SHOP ONE", "SHOP TWO", "SHOP THREE", "SHOP FOUR", "SHOP FIVE"]);
  assertAllPagesRead(statement, 2);
});

test("terms text before more transactions: rows after the terms are read", async () => {
  const page = statementPage(5, 1000, [[1, "SHOP ONE", 100], [2, "SHOP TWO", 200], [3, "SHOP THREE", 300], [4, "SHOP FOUR", 400]]);
  const [head, rows] = [page.lines.slice(0, 8), page.lines.slice(8)];
  const lines = [
    ...onPage(1, [...head, rows[0], "Important Message", "Terms and Conditions apply to all card transactions.", rows[1]]),
    ...onPage(2, ["Schedule of Charges", "Late payment fee applies above the minimum amount.", ...rows.slice(2)]),
  ];
  const statement = await readPdf("terms-before-rows.pdf", lines);
  assert.deepEqual(statement.transactions.map((row) => row.description), ["SHOP ONE", "SHOP TWO", "SHOP THREE", "SHOP FOUR"]);
  assertAllPagesRead(statement, 2);
});

test("a page with dated amounts that gives no row is NEEDS REVIEW", () => {
  const page = statementPage(6, 1000, [[1, "SHOP ONE", 100]]);
  const lines = [...onPage(1, page.lines), ...onPage(2, ["7/6/2026 weird 12.34 something"])];
  const statement = buildCardStatement(lines, undefined, { pageCount: 3 });
  assert.deepEqual(statement.pageReport.map((entry) => entry.kind), ["transactions", "unread", "blank"]);
  assert.equal(statement.reconciliation.status, "NEEDS REVIEW");
  assert.match(statement.review.reasons.join(" "), /^Page 2: lines with a date and an amount/);
});

test("credit card completeness: a printed word of a row that misses the Excel is NEEDS REVIEW", () => {
  // The parser joins at most two wrapped lines to a row's description: the third one's words are lost.
  const page = statementPage(6, 1000, [[1, "SHOP ONE", 100], [2, "SHOP TWO", 200]]);
  const lines = onPage(1, [...page.lines.slice(0, 9), "WRAP ONE", "WRAP TWO", "LOSTWORD", page.lines[9]]).map((line, index) => ({ ...line, y: 800 - index * 12 }));
  const statement = buildCardStatement(lines, undefined, { pageCount: 1, textLayer: true });
  assert.equal(statement.transactions.length, 2);
  assert.equal(statement.reconciliation.status, "NEEDS REVIEW");
  assert.deepEqual(statement.review.reasons, ['Page 1: text missing from the Excel: "LOSTWORD"']);
});

// The client's merged Axis file (customer data: kept in backend/tmp, never committed).
const realPdf = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tmp", "AXIS BANK MERGED CC.pdf");
test("real merged Axis PDF: 7 statements, all 13 pages, 447 rows", { skip: !existsSync(realPdf) && "real PDF not in backend/tmp" }, async () => {
  const statement = await convertCreditCardStatement(realPdf);
  assert.equal(statement.statementCount, 7);
  assert.equal(statement.transactions.length, 447);
  assert.equal(statement.reconciliation.checks[0].difference, 0);
  assertAllPagesRead(statement, 13);
});
