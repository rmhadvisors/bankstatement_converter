import process from "node:process";
try {
  process.loadEnvFile();
} catch (e) {
  // Ignored if loadEnvFile doesn't exist or .env is missing
}
process.env.INVOICE_HSN_DICTIONARY = "off"; // tests never read or write the client's item dictionary
delete process.env.INVOICE_PARTY_SIDE; // a deployment setting, not a test input
for (const key of ["GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "BANK_READER_PRIMARY", "BANK_READER_ESCALATE"]) delete process.env[key]; // tests never use the deployment's cloud settings

await import("./bob-502.test.mjs");
await import("./bob-273.test.mjs");
await import("./bank-ai-fallback.test.mjs");
await import("./server-flags.test.mjs");
await import("./drcr-passbook.test.mjs");
await import("./chain-passbook.test.mjs");
await import("./bccb-june-26.test.mjs");
await import("./bccb-passbook-photos.test.mjs");
await import("./tjsb-011763.test.mjs");
await import("./narration-page-break.test.mjs");
await import("./kotak-5611535323.test.mjs");
await import("./federal-dd-mon-yyyy.test.mjs");
await import("./csb-statement.test.mjs");
await import("./provided-samples.test.mjs");
await import("./icici-9043-detailed.test.mjs");
await import("./idbi-rep31-ledger.test.mjs");
await import("./bccb-018110100001093.test.mjs");
await import("./pdf-preflight-empty-content.test.mjs");
await import("./ocr-corrections.test.mjs");
await import("./ocr-crash.test.mjs");
await import("./ocr-line-reconstructor.test.mjs");
await import("./federal-ocr-tolerant.test.mjs");
await import("./idbi-finacle-scanned-ocr.test.mjs");
await import("./apna-sahakari.test.mjs");
await import("./icici-0836-scanned.test.mjs");
await import("./creditcard/ccCommon.test.mjs");
await import("./creditcard/ccValidation.test.mjs");
await import("./creditcard/ccDetector.test.mjs");
await import("./creditcard/ccConverter.test.mjs");
await import("./creditcard/hdfc45.test.mjs");
await import("./creditcard/idfc.test.mjs");
await import("./creditcard/axis.test.mjs");
await import("./creditcard/merged-statements.test.mjs");
await import("./creditcard/read-every-page.test.mjs");
await import("./creditcard/server.test.mjs");
await import("./creditcard/axis-apostrophe.test.mjs");
await import("./creditcard/client-cards.test.mjs");
await import("./creditcard/ccFallback.test.mjs");
await import("./creditcard/sbi-summary.test.mjs");
await import("./invoice/validate.test.mjs");
await import("./invoice/tally.test.mjs");
await import("./invoice/images.test.mjs");
await import("./invoice/extract.test.mjs");
await import("./invoice/sarvam.test.mjs");
await import("./invoice/rules.test.mjs");
await import("./invoice/fuelRegister.test.mjs");
await import("./invoice/live.test.mjs");

await import("./hdfc-merged-apr25-mar26.test.mjs");
await import("./bank-client-statements.test.mjs");
await import("./completeness.test.mjs");
await import("./bank-review-status.test.mjs");
await import("./layout-guards.test.mjs");
await import("./bank-validation-guards.test.mjs");
await import("./layout-guards-generic.test.mjs");
await import("./bank-expected-values.test.mjs");
await import("./bank-statement-layouts.test.mjs");
await import("./invoice/hsn.test.mjs");
