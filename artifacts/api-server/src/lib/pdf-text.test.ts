import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { parseCmap, pdfText } from "./pdf-text.ts";

/** A one-page PDF laid out (each run flips the already flipped page back, as PDFKit does) the way PDFKit writes Booking.com's printout: flipped page, Identity-H font with a ToUnicode map. */
function samplePdf(): Buffer {
  const chars = [...new Set("Booking number:6400000001Guest information:Riya SenCheck-in:Sun, Jan 10, 2027")];
  const code = (text: string) => [...text].map((ch) => (chars.indexOf(ch) + 1).toString(16).padStart(4, "0")).join("");
  const utf = (ch: string) => ch.charCodeAt(0).toString(16).padStart(4, "0");
  const cmap = [
    "begincmap",
    "1 begincodespacerange <0000><ffff> endcodespacerange",
    `1 beginbfrange <0001> <${chars.length.toString(16).padStart(4, "0")}> [${chars.map((ch) => `<${utf(ch)}>`).join(" ")}] endbfrange`,
    "endcmap",
  ].join("\n");
  const run = (x: number, y: number, text: string) => `q\n1 0 0 -1 0 800 cm\nBT\n1 0 0 1 ${x} ${y} Tm\n/F1 10 Tf\n[<${code(text)}> 0] TJ\nET\nQ`;
  const content = [
    "1 0 0 -1 0 800 cm",
    run(40, 740, "Guest information:"),
    run(40, 726, "Riya Sen"),
    run(400, 740, "Booking number:"),
    run(400, 726, "6400000001"),
    run(400, 700, "Check-"),
    run(432, 700, "in:"),
    run(400, 686, "Sun, Jan 10, 2027"),
    "BT /F2 9 Tf 1 0 0 1 40 760 Tm (Plain \\(latin\\) text) Tj ET",
  ].join("\n");
  const stream = deflateSync(Buffer.from(content, "latin1"));
  const parts = [
    "%PDF-1.3\n",
    "1 0 obj\n<< /Type /Page /MediaBox [0 0 600 800] /Contents 2 0 R /Resources << /Font << /F1 3 0 R /F2 5 0 R >> >> >>\nendobj\n",
    `2 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`,
  ];
  const tail = [
    "\nendstream\nendobj\n",
    "3 0 obj\n<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 4 0 R >>\nendobj\n",
    `4 0 obj\n<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n%%EOF\n",
  ];
  return Buffer.concat([Buffer.from(parts.join(""), "latin1"), stream, Buffer.from(tail.join(""), "latin1")]);
}

test("pdf-text · reads a flipped Identity-H page as left column, then right column", () => {
  assert.equal(
    pdfText(samplePdf()),
    ["Guest information:", "Riya Sen", "Plain (latin) text", "", "Booking number:", "6400000001", "Check-in:", "Sun, Jan 10, 2027"].join("\n"),
  );
});

test("pdf-text · anything that is not a PDF gives empty text", () => {
  assert.equal(pdfText(Buffer.from("not a pdf")), "");
  assert.equal(pdfText(Buffer.from("%PDF-1.4\n1 0 obj << /Type /Page /Contents 9 0 R >> endobj")), "");
});

test("pdf-text · ToUnicode ranges, arrays with ligatures, and single codes", () => {
  const cmap = parseCmap(
    "beginbfrange\n<0001> <0003> <0041>\n<0004> <0005> [<0066 0066> <0026>]\nendbfrange\nbeginbfchar\n<0010> <20B9>\nendbfchar",
  );
  assert.equal(cmap.width, 2);
  assert.deepEqual([1, 2, 3, 4, 5, 16].map((code) => cmap.map.get(code)), ["A", "B", "C", "ff", "&", "₹"]);
});
