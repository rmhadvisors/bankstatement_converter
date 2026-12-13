// Turns uploaded invoice files into what the model reads: a text layer (digital PDF) or JPEG page
// images (photos, HEIC, scanned PDFs). Photos get EXIF rotation (applied on load) + downscaling only -- no
// binarization, which destroys handwriting, and no page cropping (the model ignores background).
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { PDFDocument } from "pdf-lib";
import { extractPdf } from "../parsers/pdfExtractor.js";

const require = createRequire(import.meta.url);

const MAX_LONG_SIDE = 2000;
const JPEG_QUALITY = 85;
const MAX_PDF_PAGES = 10;
// A digital PDF's text layer has at least this many non-space characters; scans have ~none.
const MIN_TEXT_CHARS = 200;

function invoiceError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Magic bytes, not the file name: the name is user input.
function sniffType(buffer) {
  const ascii = (start, end) => buffer.subarray(start, end).toString("latin1");
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(0, 5) === "%PDF-") return "pdf";
  if (ascii(4, 8) === "ftyp" && /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(ascii(8, 12))) return "heic";
  return null;
}

async function loadCanvas() {
  const canvasApi = await import("@napi-rs/canvas");
  // pdf.js rendering under Node expects these browser globals (same setup as ocrExtractor). Assigned, not ??=:
  // pdfjs-dist sets them from its own older @napi-rs/canvas, whose Path2D our canvas rejects ("InvalidArg").
  globalThis.Path2D = canvasApi.Path2D;
  globalThis.DOMMatrix = canvasApi.DOMMatrix;
  globalThis.ImageData = canvasApi.ImageData;
  return canvasApi;
}

// Draw `source` (anything drawImage accepts) upright, rotated by `degrees`, long side <= MAX_LONG_SIDE.
async function toJpeg(canvasApi, source, width, height, degrees = 0, longSide = MAX_LONG_SIDE) {
  const scale = Math.min(1, longSide / Math.max(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  const quarter = degrees % 180 !== 0;
  const canvas = canvasApi.createCanvas(quarter ? h : w, quarter ? w : h);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high"; // small print stays readable when a photo is scaled down
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((degrees * Math.PI) / 180);
  ctx.drawImage(source, -w / 2, -h / 2, w, h);
  return { mediaType: "image/jpeg", data: await canvas.encode("jpeg", JPEG_QUALITY), width: canvas.width, height: canvas.height };
}

async function imageFileToJpeg(buffer, type, rotate, longSide) {
  const canvasApi = await loadCanvas();
  if (type === "heic") {
    // libheif applies the HEIF rotation itself, so only the user's rotation is added.
    const decode = require("heic-decode");
    const { width, height, data } = await decode({ buffer });
    const raw = canvasApi.createCanvas(width, height);
    raw.getContext("2d").putImageData(new canvasApi.ImageData(data, width, height), 0, 0);
    return toJpeg(canvasApi, raw, width, height, rotate, longSide);
  }
  // loadImage already applies the JPEG's EXIF orientation (phone photos come out upright), so only
  // the review screen's rotate button adds rotation here.
  const image = await canvasApi.loadImage(buffer);
  return toJpeg(canvasApi, image, image.width, image.height, rotate % 360, longSide);
}

// maxPages: the upload limit. firstPagesOnly: a longer PDF gives its first maxPages pages (bank statements), not an error.
// only: draw just these page numbers, each still at its own place (n - 1) in the returned array. The array carries totalPages.
async function renderPdfPages(buffer, rotate, longSide = MAX_LONG_SIDE, maxPages = MAX_PDF_PAGES, firstPagesOnly = false, only = null) {
  const canvasApi = await loadCanvas();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(buffer), verbosity: pdfjs.VerbosityLevel.ERRORS }).promise;
  if (pdf.numPages > maxPages && !firstPagesOnly) {
    throw invoiceError("INVOICE_TOO_MANY_PAGES", `This PDF has ${pdf.numPages} pages; an invoice upload can have at most ${maxPages}.`);
  }
  const pages = [];
  for (let n = 1; n <= Math.min(pdf.numPages, maxPages); n++) {
    if (only && !only.includes(n)) continue;
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: longSide / Math.max(base.width, base.height) });
    const canvas = canvasApi.createCanvas(Math.floor(viewport.width), Math.floor(viewport.height));
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    pages[n - 1] = await toJpeg(canvasApi, canvas, canvas.width, canvas.height, rotate, longSide);
  }
  return Object.assign(pages, { totalPages: pdf.numPages });
}

// Every page of a PDF is its own bill: -> one single-page PDF buffer per page, each read on its own (in
// parallel). A one-page PDF: null.
async function splitBillBook(buffer) {
  const source = await PDFDocument.load(buffer, { ignoreEncryption: true });
  if (source.getPageCount() < 2) return null;
  return Promise.all(source.getPageIndices().map(async (i) => {
    const doc = await PDFDocument.create();
    doc.addPage((await doc.copyPages(source, [i]))[0]);
    return Buffer.from(await doc.save());
  }));
}

// -> { kind: "text", text, pageCount } | { kind: "images", images: [{ mediaType, data, width, height }] }
// `rotate` (0/90/180/270, clockwise) comes from the review screen's rotate button; `longSide` raises the
// page-image size for dense handwritten tables (PDF pages only).
async function prepareInvoiceFile(filePath, { rotate = 0, longSide } = {}) {
  const buffer = await readFile(filePath);
  const type = sniffType(buffer);
  if (!type) throw invoiceError("INVOICE_UNSUPPORTED_FILE", "Only JPG, PNG, WEBP, HEIC photos and PDF files are supported.");
  if (type !== "pdf") return { kind: "images", images: [await imageFileToJpeg(buffer, type, rotate)] };

  const { text, pageCount } = await extractPdf(filePath);
  if (rotate === 0 && text.replace(/\s+/g, "").length >= MIN_TEXT_CHARS) return { kind: "text", text, pageCount };
  return { kind: "images", images: await renderPdfPages(buffer, rotate, longSide) };
}

// Several photos of one document (pages in upload order) -> one PDF, so the bank reader sees them as one statement.
async function imagesToPdf(buffers) {
  const { PDFDocument } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  for (const buffer of buffers) {
    const type = sniffType(buffer);
    if (!type || type === "pdf") throw invoiceError("INVOICE_UNSUPPORTED_FILE", "Combining works for photos only (JPG, PNG, WEBP, HEIC).");
    const image = await pdf.embedJpg((await imageFileToJpeg(buffer, type, 0)).data);
    pdf.addPage([image.width, image.height]).drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  return Buffer.from(await pdf.save());
}

export { imagesToPdf, imageFileToJpeg, invoiceError, prepareInvoiceFile, renderPdfPages, sniffType, splitBillBook, MAX_LONG_SIDE };
