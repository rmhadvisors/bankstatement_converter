import { parseAmount, parseDate } from "./parsers/common.js";

// Completeness: every word printed in a page's transaction table must reach some cell of the output.
// Text-layer PDFs only: on OCR scans the parsers correct misread words, so raw OCR never matches.
// Table area per page: every line printing a row's balance, grown up and down through the lines that
// touch it (gap <= 1.6x the page's median line gap: wrapped narration above/below a row); growth stops
// at a column header or a footer/total line, beyond which are the customer block and disclaimers.
// A token counts as present when it is one of the row amounts or dates, or its letters/digits occur
// inside the output text (so wrapping and spacing never matter).
const AMOUNT = /^[-+]?\(?[\d,]+\.\d{2}\)?(?:\s*(?:Cr|Dr))?$/i;
// Compared letters-only, so "CHQ.NO.", "WITHDRAWAL(DR)" and "Withdrawls:" count too.
const HEADER_WORD = /^(?:s|sno|sr|srno|txn|tran|transactions?|date|value|posting|particulars|narration|description|details|remarks|chq|chqno|cheque|ref|refno|reference|no|number|debit|credit|withdrawals?|withdrawls?|deposits?|balance|amount|dr|cr|inr|domestic|international|branch|code|instrument|type|id|mode|opening|closing|total|count|page|name|ddmmyyyy)$/;
const FOOTER = /^(?:\d+\s+)?(?:page\s*(?:\d+|total)|transaction total|account summary|count|registered office|this is a (?:system|computer) generated|\*+\s*end of|-+\s*end of|carried forward|brought forward|continued|statement summary|(?:opening|closing|clr) ?bal(?:ance)?|b\/f|grand total|totals?)\b|^[-=_*]{5,}$/i;
const MAX_REPORTED = 50;

const norm = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const cents = (value) => Math.abs(Math.round(value * 100));
const amountOf = (token) => (AMOUNT.test(token) ? parseAmount(token.replace(/^\+|[()]|\s*(?:Cr|Dr)$/gi, "")) : null);
const dayKey = (date) => (date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : null);

// A (repeated) column header line: mostly header words, e.g. "Date", "Value Date Particulars ... Balance".
function isHeader(line) {
  const words = String(line.text || "").trim().split(/\s+/);
  // A word that is only a format note, e.g. "(dd/mm/yyyy)", counts as header text.
  const hits = words.filter((word) => /^\(.*\)$/.test(word) || HEADER_WORD.test(word.replace(/\(.*\)/, "").toLowerCase().replace(/[^a-z]/g, ""))).length;
  return hits === words.length || hits >= Math.max(2, words.length * 0.6);
}

function checkCompleteness(statement, lines = []) {
  const rows = statement.transactions || [];
  const amounts = new Set();
  const dates = new Set();
  // The sheet also prints these labels.
  const texts = ["Opening Balance Closing Balance Grand Total"];
  const add = (value) => {
    if (value instanceof Date) dates.add(dayKey(value));
    else if (typeof value === "number" && Number.isFinite(value)) amounts.add(cents(value));
    else if (typeof value === "string") texts.push(value);
  };
  for (const row of rows) Object.values(row).forEach(add);
  // Cut-off cells ("17/Apr/20", "1,03,000.") are a prefix of the full value: output dates and amounts as text too.
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  for (const day of dates) {
    const [y, m, d] = String(day).split("-");
    if (day) texts.push(`${d}${MONTHS[m - 1]}${y} ${d}${m}${y} ${d}${m}${y.slice(2)} ${y}${m}${d}`);
  }
  for (const value of amounts) texts.push(String(value).padStart(3, "0"));
  Object.values(statement.printedTotals || {}).forEach(add);
  for (const value of Object.values(statement.reconciliation || {})) if (typeof value === "number") add(value);
  const outText = norm(texts.join(" "));
  // A date cell split over two lines prints "17/Apr/20" + "25": its pieces are output too.
  const datePieces = new Set([...dates].flatMap((date) => (date ? date.split("-") : [])));
  const balances = new Set(rows.filter((row) => typeof row.balance === "number").map((row) => cents(row.balance)));
  const anchors = balances.size ? balances : amounts;

  const present = (token) => {
    const amount = amountOf(token);
    if (amount !== null && amounts.has(cents(amount))) return true;
    if (dates.has(dayKey(parseDate(token)))) return true;
    if (/^\d{2,4}$/.test(token) && datePieces.has(token.padStart(2, "0"))) return true;
    if (/^(?:Cr|Dr)\.?$/i.test(token)) return true; // the side of an amount: its column in the output
    const key = norm(token);
    return !key || outText.includes(key);
  };

  const missing = [];
  const pages = new Map();
  for (const line of lines) pages.set(line.pageNumber, [...(pages.get(line.pageNumber) || []), line]);
  for (const [page, pageLines] of pages) {
    const footer = (line) => FOOTER.test(String(line.text || "").trim());
    const outside = (line) => footer(line) || isHeader(line);
    const isAnchor = (line) => !outside(line) && String(line.text || "").split(/\s+/).some((token) => anchors.has(cents(amountOf(token) ?? NaN)));
    const anchorIndexes = pageLines.flatMap((line, index) => (isAnchor(line) ? [index] : []));
    if (!anchorIndexes.length) continue;
    const gaps = pageLines.slice(1).map((line, index) => Math.abs(line.y - pageLines[index].y)).filter((gap) => gap > 0).sort((a, b) => a - b);
    const limit = (gaps[Math.floor(gaps.length / 2)] || 12) * 1.6;
    const table = new Set(anchorIndexes);
    for (const anchor of anchorIndexes) {
      for (const step of [-1, 1]) {
        for (let i = anchor + step; pageLines[i] && !outside(pageLines[i]) && Math.abs(pageLines[i].y - pageLines[i - step].y) <= limit; i += step) table.add(i);
      }
    }

    for (const line of pageLines.filter((_, index) => table.has(index))) {
      // A row's leading S.NO is its position, which the sheet's row order already carries.
      const serial = isAnchor(line) ? /^\d{1,5}$/ : /^$/;
      const lost = String(line.text || "").trim().split(/\s+/).filter((word, index) => !(index === 0 && serial.test(word)) && !present(word));
      if (lost.length) missing.push({ page, text: lost.join(" ") });
    }
  }
  return { missing };
}

// Review-sheet lines: "Page 3: text missing from the Excel: ...". Capped so a broken parser still gives a usable sheet.
function completenessReasons(completeness) {
  const missing = completeness?.missing || [];
  const reasons = missing.slice(0, MAX_REPORTED).map((item) => `Page ${item.page}: text missing from the Excel: "${item.text}"`);
  if (missing.length > MAX_REPORTED) reasons.push(`... and ${missing.length - MAX_REPORTED} more line(s) with text missing from the Excel.`);
  return reasons;
}

export { checkCompleteness, completenessReasons };
