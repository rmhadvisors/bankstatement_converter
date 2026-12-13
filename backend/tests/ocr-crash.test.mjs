// Two failures seen on a Kotak statement: a page Tesseract cannot read killed the server, and the page images for
// Gemini failed with "InvalidArg" because pdfjs-dist had already installed another canvas version's Path2D.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, clip, endPath, rectangle } from "pdf-lib";
import "pdfjs-dist/legacy/build/pdf.mjs"; // first, as in the server
import { renderPdfPages } from "../src/invoice/images.js";
import { createTesseractJsPool } from "../src/parsers/ocrExtractor.js";

const doc = await PDFDocument.create();
doc.addPage([200, 200]).pushOperators(rectangle(10, 10, 100, 100), clip(), endPath()); // a clip path is what failed
const pages = await renderPdfPages(Buffer.from(await doc.save()), 0);
assert.equal(pages.length, 1);

const dir = await mkdtemp(join(tmpdir(), "ocr-crash-"));
const pool = await createTesseractJsPool(1);
try {
  const bad = join(dir, "bad.png");
  await writeFile(bad, "not an image");
  await assert.rejects(pool.ocr(bad).catch((error) => { throw new Error(String(error)); })); // rejects, and the process is still here
} finally {
  await pool.terminate();
  await rm(dir, { recursive: true, force: true });
}
console.log("ocr-crash: ok");
