import path from "node:path";
import { runPdfContentPreflight } from "../parsers/pdfPreflight.js";
import { extractPdf } from "../parsers/pdfExtractor.js";
import { extractScannedFile } from "../parsers/ocrExtractor.js";
import { verifyWorkbookBuffer } from "../parsers/converter.js";
import { linesToText } from "./ccCommon.js";
import { classifyStatement, detectIssuer } from "./ccDetector.js";
import { checkRunningBalance, reconcile, removeDuplicateRows } from "./ccValidation.js";
import { buildCreditCardWorkbookBuffer } from "./ccExcelWriter.js";
import { isHdfcCardLayout, parseHdfcCard } from "./issuers/hdfcCard.js";
import { isIciciCardLayout, parseIciciCard } from "./issuers/iciciCard.js";
import { isSbiCardLayout, parseSbiCard } from "./issuers/sbiCard.js";
import { isAxisCardLayout, parseAxisCard } from "./issuers/axisCard.js";
import { extractSummary, isGenericCardLayout, parseGenericCard } from "./issuers/genericCard.js";
import { checkCompleteness, completenessReasons } from "../parsers/completeness.js";
import { buildPageReport, pageReportReasons, transactionTableLines } from "../parsers/pageReport.js";
import { applyFallbackNotes, parseByHeaderColumns } from "./ccFallback.js";

const ISSUER_PARSERS = [
  { isLayout: isHdfcCardLayout, parse: parseHdfcCard },
  { isLayout: isIciciCardLayout, parse: parseIciciCard },
  { isLayout: isSbiCardLayout, parse: parseSbiCard },
  { isLayout: isAxisCardLayout, parse: parseAxisCard },
  { isLayout: isGenericCardLayout, parse: parseGenericCard },
];

function ccError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// pdf.js throws PasswordException with a numeric code (1 = needs password, 2 = wrong password)
// from the preflight, before extractPdf gets a chance to map it.
function asPasswordError(error) {
  if (
    error?.name === "PasswordException" ||
    error?.code === "PASSWORD_REQUIRED" ||
    error?.code === "INVALID_PASSWORD"
  ) {
    const wrong = error.code === 2 || error.code === "INVALID_PASSWORD";
    return wrong
      ? ccError(
          "WRONG_PASSWORD",
          "The PDF password is incorrect. Card statement passwords are often the first 4 letters of your name plus your birth date (DDMM).",
        )
      : ccError(
          "PASSWORD_REQUIRED",
          "This statement is password protected. Enter its password and try again.",
        );
  }
  return error;
}

async function extractCardText(filePath, password) {
  if (path.extname(filePath).toLowerCase() !== ".pdf") return extractScannedFile(filePath);

  let extraction;
  try {
    await runPdfContentPreflight(filePath, password);
    extraction = await extractPdf(filePath, password);
  } catch (error) {
    throw asPasswordError(error);
  }

  const pagesWithText = new Set(extraction.lines.map((line) => line.pageNumber)).size;
  if (extraction.lines.length > 0 && pagesWithText >= extraction.pageCount / 2) return extraction;

  // TODO: OCR for password-protected scans. ocrExtractor splits pages with pdf-lib, which cannot
  // decrypt. pdf.js can: open with { password }, render each page to an @napi-rs/canvas canvas
  // (as ocrExtractor's runLocalPdfOcr already does for unencrypted PDFs) and OCR those images.
  if (password) {
    throw ccError(
      "ENCRYPTED_SCAN_UNSUPPORTED",
      "This statement is a password-protected scanned PDF, which can't be OCR'd yet. Remove the password (print to PDF) and upload it again.",
    );
  }
  return extractScannedFile(filePath);
}

async function convertCreditCardStatement(filePath, { password = "" } = {}) {
  const extraction = await extractCardText(filePath, password);
  return buildCardStatement(extraction.lines || [], extraction.text, {
    pageCount: extraction.pageCount,
    textLayer: extraction.source === "pdf",
  });
}

// Printed per-statement totals: summed when every statement prints them, else dropped.
const STATEMENT_TOTALS = ["purchasesDebits", "otherDebits", "cashAdvance", "paymentsCredits", "otherCredits", "financeCharges"];
const DAY_MS = 86400000;

// Consecutive lines of one page (lines without a page number are one page).
function pagesOf(lines) {
  const pages = [];
  for (const line of lines) {
    const current = pages.at(-1);
    if (current && current[0]?.pageNumber === line?.pageNumber) current.push(line);
    else pages.push([line]);
  }
  return pages;
}

// A merged file holds several monthly statements. A page opens a new statement when it prints its own
// summary (a total due and an opening/previous balance) with a different total due from the statement
// being read: a header repeated on every page of one statement carries the same figures. End markers
// and terms text split nothing; every page is read.
// ponytail: two consecutive months with the identical total due are read as one statement; the
// overall reconciliation (first opening + all rows = last total due) still holds.
function splitStatements(lines) {
  const parts = [];
  for (const page of pagesOf(lines)) {
    const { totalAmountDue: due, previousBalance } = extractSummary(page);
    const opens = due !== undefined && previousBalance !== undefined;
    const current = parts.at(-1);
    if (!current || (opens && current.due !== undefined && due !== current.due)) {
      parts.push({ due: opens ? due : undefined, lines: [...page] });
    } else {
      current.lines.push(...page);
      if (opens) current.due ??= due;
    }
  }
  return parts.map((part) => part.lines);
}

function parseStatements(lines, parse) {
  const parts = splitStatements(lines).map((part) => parse(part));
  if (parts.length === 1) return { ...parts[0], chainWarnings: [] };

  const first = parts[0].summary;
  const last = parts.at(-1).summary;
  const summary = { ...first, ...last, previousBalance: first.previousBalance, periodFrom: first.periodFrom, periodTo: last.periodTo };
  for (const key of STATEMENT_TOTALS) {
    summary[key] = parts.every((p) => p.summary[key] !== undefined)
      ? Math.round(parts.reduce((sum, p) => sum + p.summary[key], 0) * 100) / 100
      : undefined;
  }
  // Each statement opens with the previous one's total due, about a month after it; otherwise a month is missing.
  const chainWarnings = parts.slice(1).flatMap((p, k) => {
    const before = parts[k].summary;
    const warnings = [];
    const due = before.totalAmountDue;
    const open = p.summary.previousBalance;
    if (due !== undefined && open !== undefined && Math.abs(due - open) > 0.01) {
      warnings.push(`Statement ${k + 2} of ${parts.length} opens at ₹${open} but statement ${k + 1} closed at ₹${due}: a statement may be missing in between.`);
    }
    // The same field on both statements: one may print only a due date, the other only a statement date.
    const key = ["paymentDueDate", "statementDate", "periodTo"].find((field) => before[field] && p.summary[field]);
    const gap = key ? (p.summary[key] - before[key]) / DAY_MS : null;
    if (gap !== null && gap > 40) {
      warnings.push(`Statement ${k + 2} of ${parts.length} is ${Math.round(gap)} days after statement ${k + 1}: a month appears to be missing.`);
    }
    return warnings;
  });
  return {
    summary,
    transactions: parts.flatMap((p) => p.transactions),
    emiSummary: parts.flatMap((p) => p.emiSummary ?? []),
    otherLines: parts.flatMap((p) => p.otherLines ?? []),
    statementCount: parts.length,
    chainWarnings,
  };
}

// Everything after text extraction: classify, parse, de-duplicate, verify, reconcile. Separate so
// tests can feed it extracted (redacted) lines without the PDF.
function buildCardStatement(lines, text = linesToText(lines), { pageCount = 0, textLayer = false } = {}) {
  const kind = classifyStatement(text);
  if (kind !== "credit_card") {
    throw ccError(
      "NOT_A_CREDIT_CARD_STATEMENT",
      kind === "bank"
        ? "This looks like a bank account statement, not a credit card statement. Use the Bank Statement converter instead."
        : "This doesn't look like a credit card statement: no minimum amount due, payment due date or credit limit was found.",
    );
  }

  const issuer = detectIssuer(text);
  const parser = ISSUER_PARSERS.find((candidate) => candidate.isLayout(lines));
  const parsed = parseStatements(lines, parser.parse);
  const { summary, emiSummary } = parsed;
  let transactions = parsed.transactions;

  // No parser found a row. If the text still has dated lines with amounts, read the table by its header columns;
  // it is reconciled and labelled below. Dated lines that cannot be read at all get a specific error, never the bare one.
  let fallback = null;
  if (transactions.length === 0) {
    fallback = parseByHeaderColumns(lines, { cardLast4: summary.cardLast4 ?? null, cardHolder: summary.cardHolder ?? null });
    if (fallback.rows.length) transactions = fallback.rows;
    else if (fallback.candidates > 0) {
      throw ccError(
        "LAYOUT_NOT_RECOGNISED",
        `This ${issuer?.name ?? "card"} statement has ${fallback.candidates} dated line(s) with amounts, but none could be read: ${fallback.problems.join("; ")}. Headers found: ${fallback.headers.join(", ") || "none"}. Send this PDF so the layout can be added.`,
      );
    }
  }

  if (transactions.length === 0) {
    throw issuer
      ? ccError(
          "NO_TRANSACTIONS_FOUND",
          `No transactions could be read from this ${issuer.name} credit card statement.`,
        )
      : ccError(
          "UNSUPPORTED_ISSUER",
          "This card issuer isn't supported yet and no transactions could be read from the statement.",
        );
  }

  summary.issuer = issuer?.name ?? null;
  const deduped = removeDuplicateRows(transactions);
  // Before reconcile: the running balance may correct Debit/Credit types that totals depend on.
  const runningBalance = checkRunningBalance(summary, deduped.transactions);
  const reconciliation = reconcile(summary, deduped.transactions, runningBalance);
  if (fallback?.rows.length) applyFallbackNotes(reconciliation, fallback);
  reconciliation.warnings.push(...parsed.chainWarnings);

  // Every page accounted for, and (text PDFs) every printed word of a transaction row in the Excel.
  // Other lines (points, offers) are read, so their pages are not unread; they never enter the totals.
  const otherLines = parsed.otherLines ?? [];
  const pageReport = buildPageReport(lines, deduped.transactions, pageCount, otherLines);
  const completeness = textLayer ? checkCompleteness(
        // The workbook prints EMI eligibility as the statement does ("Convert").
        { transactions: [...deduped.transactions.map((row) => (row.emiEligible ? { ...row, emi: "Convert" } : row)), ...otherLines], reconciliation },
        transactionTableLines(lines),
      ) : { missing: [] };
  const reasons = [...pageReportReasons(pageReport), ...completenessReasons(completeness)];
  if (reasons.length) {
    reconciliation.status = "NEEDS REVIEW";
    reconciliation.warnings.push("Some pages or printed text did not reach the Excel: see the Review Required sheet.");
  }
  return {
    summary,
    transactions: deduped.transactions,
    emiSummary,
    duplicatesRemoved: deduped.removed,
    statementCount: parsed.statementCount ?? 1,
    otherLines,
    reconciliation,
    pageReport,
    completeness,
    review: { status: reasons.length ? "needs_review" : "ok", reasons },
  };
}

async function convertCreditCardToExcelBuffer(filePath, options = {}) {
  const statement = await convertCreditCardStatement(filePath, options);
  const buffer = await buildCreditCardWorkbookBuffer(statement);
  await verifyWorkbookBuffer(buffer);
  return { buffer, statement };
}

export { buildCardStatement, convertCreditCardStatement, convertCreditCardToExcelBuffer };
