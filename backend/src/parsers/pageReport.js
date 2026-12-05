import { DATE_SRC } from "../creditcard/ccCommon.js";

// Page report: every page 1..N is accounted for, either by the transaction rows read from it or as a
// non-transaction page (blank, cover, summary, terms) with the reason. A page that prints lines starting
// with a date and carrying an amount is a transaction page, never anything else: if none of those
// lines reached a row, the page is "unread" and the file needs review.
// A line "reached a row" when one of its amounts is an amount of some output row.
const DATE_START_RE = new RegExp(String.raw`^(?:\d{1,5}\s+)?(?:${DATE_SRC}|\d{1,2}\.\d{1,2}\.\d{2,4}|\d{4}-\d{2}-\d{2})(?![\d])`, "i");
const AMOUNT_RE = /(?<![\d.,])(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2}(?!\.?\d)/g;
const TERMS_RE = /terms|conditions|important\s+(?:message|information|notes?)|schedule\s+of\s+charges|disclaimer|grievance|nodal\s+officer|abbreviations|unless\s+the\s+constituent/i;
const SUMMARY_RE = /summary|total\s+(?:amount|payment)\s+due|minimum\s+(?:amount|payment)\s+due|opening\s+balance|previous\s+balance|closing\s+balance|credit\s+limit/i;

const cents = (value) => Math.abs(Math.round(value * 100));
const amountsIn = (text) => [...String(text).matchAll(AMOUNT_RE)].map((match) => cents(Number(match[0].replace(/,/g, ""))));

// otherLines: dated lines that are not debits or credits (reward points, EMI offers), read into their own sheet.
function buildPageReport(lines = [], transactions = [], pageCount = 0, otherLines = []) {
  const amountsOf = (rows) => new Set(rows.flatMap((row) => Object.values(row).filter((v) => typeof v === "number" && Number.isFinite(v) && v !== 0).map(cents)));
  const output = amountsOf(transactions);
  const other = amountsOf(otherLines.map(({ amount }) => ({ amount })));
  const pages = new Map();
  for (const line of lines) {
    if (!Number.isInteger(line?.pageNumber)) continue;
    pages.set(line.pageNumber, [...(pages.get(line.pageNumber) || []), String(line.text ?? "").trim()].filter(Boolean));
  }
  const last = Math.max(pageCount || 0, ...pages.keys(), 0);
  const report = [];
  for (let page = 1; page <= last; page += 1) {
    const texts = pages.get(page) || [];
    const dated = texts.filter((text) => DATE_START_RE.test(text));
    const candidates = dated.filter((text) => amountsIn(text).length);
    const read = candidates.filter((text) => amountsIn(text).some((value) => output.has(value)));
    const others = candidates.filter((text) => !read.includes(text) && amountsIn(text).some((value) => other.has(value)));
    if (candidates.length) {
      const unmatched = candidates.length - read.length - others.length;
      const note = [others.length && `${others.length} other line(s), not debits or credits`, unmatched && `${unmatched} dated line(s) with amounts matched no row`].filter(Boolean).join("; ");
      report.push(read.length || others.length
        ? { page, kind: read.length ? "transactions" : "other lines", rows: read.length, note }
        : { page, kind: "unread", rows: 0, note: `${candidates.length} line(s) with a date and an amount, but no transaction was read from this page` });
    } else if (dated.length && texts.some((text) => amountsIn(text).some((value) => output.has(value)))) {
      report.push({ page, kind: "transactions", rows: dated.length, note: "dates and amounts printed on separate lines" });
    } else {
      const all = texts.join("\n");
      const kind = !texts.length ? "blank" : TERMS_RE.test(all) ? "terms" : SUMMARY_RE.test(all) ? "summary" : "cover";
      report.push({ page, kind, rows: 0, note: kind === "blank" ? "no text on the page" : "no line starts with a date and carries an amount" });
    }
  }
  return report;
}

const isTransactionLine = (text) => DATE_START_RE.test(String(text ?? "").trim()) && amountsIn(text).length > 0;

// The transaction table of each page: its dated lines with an amount and the lines between them
// (wrapped descriptions). A summary box above the table, the text after its last row, and a terms or
// message block between rows (up to the next dated row) are not part of any row.
function transactionTableLines(lines = []) {
  const table = [];
  let pending = null; // lines after the last row, kept once another row follows
  let page;
  for (const line of lines) {
    const text = String(line?.text ?? "");
    if (line?.pageNumber !== page) [page, pending] = [line?.pageNumber, null];
    if (isTransactionLine(text)) {
      table.push(...(pending || []), line);
      pending = [];
    } else if (TERMS_RE.test(text)) pending = null;
    else pending?.push(line);
  }
  return table;
}

function pageReportReasons(report = []) {
  const unread = report.filter((entry) => entry.kind === "unread").map((entry) => entry.page);
  return unread.length
    ? [`Page${unread.length > 1 ? "s" : ""} ${unread.join(", ")}: lines with a date and an amount were found but no transaction was read from ${unread.length > 1 ? "them" : "it"}; check ${unread.length > 1 ? "these pages" : "this page"} against the PDF.`]
    : [];
}

const pageReportLog = (report = []) =>
  report.map((entry) => `Page ${entry.page}: ${entry.kind === "transactions" ? `${entry.rows} row(s)` : entry.kind}${entry.note ? ` (${entry.note})` : ""}`).join("; ");

function addPageReportSheet(workbook, report = []) {
  const sheet = workbook.addWorksheet("Page Report");
  sheet.columns = [
    { header: "Page", width: 8 },
    { header: "Content", width: 16 },
    { header: "Rows read", width: 11 },
    { header: "Note", width: 70 },
  ];
  sheet.getRow(1).font = { bold: true };
  for (const entry of report) {
    const row = sheet.addRow([entry.page, entry.kind === "unread" ? "NOT READ" : entry.kind, entry.rows, entry.note]);
    if (entry.kind === "unread") row.font = { bold: true, color: { argb: "FFC00000" } };
  }
}

export { addPageReportSheet, buildPageReport, pageReportLog, pageReportReasons, transactionTableLines };
