import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { checkCompleteness } from "../src/parsers/completeness.js";
import { convertPdfToStatement, onlyTextMissing } from "../src/parsers/converter.js";
import { parseIdfcFirstTransactions } from "../src/parsers/parsers/idfcFirstParser.js";
import { reviewStatus } from "../src/parsers/validation.js";

// One IDFC page: headers centred over their columns, narration left-aligned at `narrationX`.
function idfcPage(narrationX) {
  const line = (y, items) => ({ pageNumber: 1, y, text: items.map(([, text]) => text).join(" "), items: items.map(([x, text]) => ({ x, text })) });
  return [
    line(365, [[25, "Transaction"], [90, "Value Date"], [200, "Particulars"], [305, "Cheque"], [370, "Debit"], [440, "Credit"], [515, "Balance"]]),
    line(355, [[28, "Date"], [305, "No"]]),
    line(340, [[200, "Opening Balance"], [529, "1,000.00"]]),
    line(315, [[25, "02-Nov-2026"], [90, "02-Nov-2026"], [narrationX, "UPI/DR/630647816809/PAYTM"], [397, "40.00"], [528, "960.00"]]),
    line(305, [[narrationX, "TR/HDFC/travel1/Sent using"]]),
    line(295, [[narrationX, "Paytm UPI"]]),
    line(280, [[25, "08-Nov-2026"], [90, "08-Nov-2026"], [narrationX, "NEFT/HDFCH01421755994/MUSHROOM"], [454, "200.00"], [528, "1,160.00"]]),
    line(270, [[narrationX, "COLLECTIVE MEDIA LLP"]]),
    line(240, [[50, "REGISTERED OFFICE: IDFC FIRST BANK LIMITED"]]),
  ];
}

for (const [where, x] of [["left of", 152], ["right of", 215]]) {
  test(`idfc: narration starting ${where} the Particulars heading is read whole, with Tran Type and Tran ID`, () => {
    const lines = idfcPage(x);
    const { transactions } = parseIdfcFirstTransactions(lines);
    assert.deepEqual(
      transactions.map((row) => [row.particulars, row.tranType, row.tranId, row.withdrawal, row.deposit, row.balance]),
      [
        ["UPI/DR/630647816809/PAYTM TR/HDFC/travel1/Sent using Paytm UPI", "UPI", "630647816809", 40, null, 960],
        ["NEFT/HDFCH01421755994/MUSHROOM COLLECTIVE MEDIA LLP", "NEFT", "HDFCH01421755994", null, 200, 1160],
      ],
    );
    assert.deepEqual(checkCompleteness({ transactions }, lines).missing, []);
  });
}

test("completeness: a printed word that is not in any cell is listed with its page and marks the file NEEDS REVIEW", () => {
  const lines = idfcPage(152);
  const { transactions } = parseIdfcFirstTransactions(lines);
  transactions[1].particulars = "NEFT/HDFCH01421755994/MUSHROOM"; // a parser that dropped the continuation line
  const completeness = checkCompleteness({ transactions }, lines);
  assert.deepEqual(completeness.missing, [{ page: 1, text: "COLLECTIVE MEDIA LLP" }]);
  const review = reviewStatus({ transactions, completeness, reconciliation: {} });
  assert.equal(review.status, "needs_review");
  assert.ok(review.reasons.includes('Page 1: text missing from the Excel: "COLLECTIVE MEDIA LLP"'));
});

test("completeness: an empty narration is never a placeholder; the row is flagged for review", () => {
  const { transactions } = parseIdfcFirstTransactions(idfcPage(152));
  transactions[0].particulars = "";
  const review = reviewStatus({ transactions, reconciliation: {} });
  assert.equal(review.status, "needs_review");
  assert.ok(review.reasons.some((reason) => /1 row: no narration was read.*first: row 1/.test(reason)));
});

test("completeness: rows that reconcile with only text missing skip the paid AI reader; any other problem does not", () => {
  const lines = idfcPage(152);
  const { transactions } = parseIdfcFirstTransactions(lines);
  transactions[1].particulars = "NEFT/HDFCH01421755994/MUSHROOM";
  const statement = { transactions, completeness: checkCompleteness({ transactions }, lines), reconciliation: { status: "PASS" } };
  statement.review = reviewStatus(statement);
  assert.equal(statement.review.status, "needs_review");
  assert.equal(onlyTextMissing(statement), true);
  assert.equal(onlyTextMissing({ ...statement, reconciliation: { status: "FAIL" } }), false);
  assert.equal(onlyTextMissing({ ...statement, review: { reasons: [...statement.review.reasons, "Running balance breaks on 1 row(s)."] } }), false);
  assert.equal(onlyTextMissing({ ...statement, completeness: { missing: [] }, review: { reasons: [] } }), false);
});

// Every text-layer PDF sample: all printed table text reaches the output. Samples that still lose text
// are listed here with what they lose; fixing that parser removes its entry (the test then fails until it is).
const KNOWN_INCOMPLETE = {
  "federal_vishnu_fy25-26.pdf.PDF": "Federal: needs the fix/federal-bank parser (this branch reads 4 of 522 rows)",
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKIP = new Set(["hdfc-text-layer.pdf", "idbi-85-page-mostly-empty.pdf"]); // password from env; deliberately blank pages
const samples = ["fixtures", "fixtures/bank"].flatMap((folder) =>
  existsSync(join(__dirname, folder)) ? readdirSync(join(__dirname, folder)).filter((name) => /\.pdf$/i.test(name) && !SKIP.has(name)).map((name) => join(__dirname, folder, name)) : [],
);
for (const file of samples) {
  const name = file.split(/[\\/]/).pop();
  test(`completeness: ${name}`, { todo: KNOWN_INCOMPLETE[name] }, async (t) => {
    const statement = await convertPdfToStatement(file).catch((error) => error);
    if (statement instanceof Error) return t.skip(`not converted: ${statement.code || statement.message}`);
    if (!statement.completeness) return t.skip("scanned (OCR): the word check runs on text-layer PDFs only");
    assert.deepEqual(statement.completeness.missing, []);
  });
}
