import { readFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";

import jsQR from "jsqr";
import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";

import { findPackPdf } from "./arrival-pack.ts";
import { parseWifiQr, type PosterWifi } from "./stay-pack-rules.ts";

const QUIET = 40; // a white margin around the image, which a QR needs to be found

/**
 * The network and password in the Wi-Fi QR printed on the owner's arrival poster, read from the PDF so the
 * password is never typed into the code. Null when there is none. Only seeds the Arrival pack (guest-info-repo.ts).
 */
export async function posterWifi(): Promise<PosterWifi | null> {
  const file = findPackPdf();
  if (!file) return null;
  const pdf = await PDFDocument.load(await readFile(file));
  for (const [, object] of pdf.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
    if (object.dict.get(PDFName.of("Filter")) !== PDFName.of("FlateDecode")) continue;
    const width = object.dict.lookup(PDFName.of("Width"), PDFNumber).asNumber();
    const height = object.dict.lookup(PDFName.of("Height"), PDFNumber).asNumber();
    const rows = inflateSync(object.contents);
    const stride = width * 3;
    // shortcut: 8-bit RGB with PNG rows only, as the poster's image is; extend if a new poster stores its QR another way
    if (rows.length !== height * (stride + 1)) continue;
    const rgb = pngRows(rows, height, stride);
    const w = width + QUIET * 2;
    const h = height + QUIET * 2;
    const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
    for (let i = 0; i < width * height; i++) rgba.set(rgb.subarray(i * 3, i * 3 + 3), ((Math.floor(i / width) + QUIET) * w + (i % width) + QUIET) * 4);
    const wifi = parseWifiQr(jsQR(rgba, w, h)?.data ?? "");
    if (wifi) return wifi;
  }
  return null;
}

/** Undoes PNG's per-row filters (the PDF's /Predictor 15) for 3-byte pixels. */
function pngRows(rows: Buffer, height: number, stride: number): Uint8Array {
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = rows[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= 3 ? out[at - 3]! : 0;
      const up = y ? out[at - stride]! : 0;
      const corner = x >= 3 && y ? out[at - stride - 3]! : 0;
      const p = left + up - corner;
      const [dl, du, dc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
      const paeth = dl <= du && dl <= dc ? left : du <= dc ? up : corner;
      out[at] = rows[y * (stride + 1) + 1 + x]! + [0, left, up, (left + up) >> 1, paeth][filter]!;
    }
  }
  return out;
}
