import assert from "node:assert/strict";
import test from "node:test";
import { buildCardStatement } from "../../src/creditcard/ccConverter.js";

// Two monthly statements merged into one PDF: both are read, not just the one before the first
// "End of Statement"; a missing month between them is reported.
const statement = (page, open, due, rows) => [
  "Total Payment Due Minimum Payment Due Payment Due Date",
  `${due} Dr 500.00 Dr 03/07/2026`,
  `Opening Balance ${open}`,
  "Credit Limit 100,000.00",
  "Date Transaction Details Amount (INR) Debit/Credit",
  ...rows,
  "**** End of Statement ****",
  "Terms and conditions apply 01/01/2026 99.00",
].map((text) => ({ text, pageNumber: page }));

test("merged card statements: every statement is read and the totals reconcile", () => {
  const lines = [
    ...statement(1, "1,000.00", "1,300.00", ["05/05/2026 SHOP A ₹ 300.00 Debit"]),
    ...statement(2, "1,300.00", "1,250.00", ["05/06/2026 SHOP B ₹ 200.00 Debit", "06/06/2026 PAYMENT ₹ 250.00 Credit"]),
  ];
  const { summary, transactions, reconciliation } = buildCardStatement(lines);
  assert.deepEqual(transactions.map((t) => t.description), ["SHOP A", "SHOP B", "PAYMENT"]);
  assert.equal(summary.previousBalance, 1000);
  assert.equal(summary.totalAmountDue, 1250);
  assert.equal(reconciliation.status, "OK");
  assert.deepEqual(reconciliation.warnings, []);
});

test("merged card statements: a gap between statements is warned about", () => {
  const lines = [
    ...statement(1, "1,000.00", "1,300.00", ["05/05/2026 SHOP A ₹ 300.00 Debit"]),
    ...statement(2, "1,900.00", "2,100.00", ["05/07/2026 SHOP C ₹ 200.00 Debit"]),
  ];
  const { transactions, reconciliation } = buildCardStatement(lines);
  assert.equal(transactions.length, 2);
  assert.match(reconciliation.warnings.join(" "), /statement may be missing/);
});
