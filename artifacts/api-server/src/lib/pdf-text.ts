import { inflateSync } from "node:zlib";

/**
 * Plain text out of a small, machine-made PDF (OTA confirmations), using
 * only node:zlib. Text is grouped into lines by position, left half of the
 * page first, then the right half, so a two-column "label above value"
 * layout reads as label, value.
 *
 * shortcut: no object streams (PDF 1.5+ /ObjStm), no Type3 fonts, no
 * rotated text; good for PDFKit-style files such as Booking.com's printout.
 * Swap for pdfjs if a channel's PDF ever comes back empty.
 */

type Matrix = [number, number, number, number, number, number];
type Item = { x: number; y: number; seq: number; text: string };
type Cmap = { width: number; map: Map<number, string> };
type PdfObject = { dict: string; stream: string | null };

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

function readObjects(pdf: string): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  // shortcut: lazy match to endobj; a compressed stream containing the bytes "endobj" would be cut short.
  for (const match of pdf.matchAll(/(\d+)\s+\d+\s+obj\b([\s\S]*?)\bendobj\b/g)) {
    const body = match[2]!;
    const start = body.search(/\bstream\r?\n/);
    if (start < 0) {
      objects.set(Number(match[1]), { dict: body, stream: null });
      continue;
    }
    const dict = body.slice(0, start);
    const dataStart = body.indexOf("\n", start) + 1;
    const end = body.lastIndexOf("endstream");
    let raw = body.slice(dataStart, end < 0 ? undefined : end).replace(/\r?\n$/, "");
    if (/\/FlateDecode/.test(dict)) {
      try {
        raw = inflateSync(Buffer.from(raw, "latin1")).toString("latin1");
      } catch {
        raw = "";
      }
    } else if (/\/Filter/.test(dict)) {
      raw = ""; // an image or another encoding: not text
    }
    objects.set(Number(match[1]), { dict, stream: raw });
  }
  return objects;
}

function utf16(hex: string): string {
  const bytes = Buffer.from(hex.length % 2 ? `${hex}0` : hex, "hex");
  let out = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
  return out;
}

export function parseCmap(cmap: string): Cmap {
  const map = new Map<number, string>();
  let width = 1;
  const note = (src: string) => {
    width = Math.max(width, Math.ceil(src.length / 2));
  };
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F\s]*)>/g)) {
      note(pair[1]!);
      map.set(parseInt(pair[1]!, 16), utf16(pair[2]!.replace(/\s/g, "")));
    }
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const range of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]*\]|<[0-9a-fA-F\s]*>)/g)) {
      note(range[1]!);
      const lo = parseInt(range[1]!, 16);
      const hi = parseInt(range[2]!, 16);
      if (hi < lo || hi - lo > 65535) continue;
      if (range[3]!.startsWith("[")) {
        const targets = [...range[3]!.matchAll(/<([0-9a-fA-F\s]*)>/g)].map((t) => utf16(t[1]!.replace(/\s/g, "")));
        targets.forEach((text, i) => {
          if (lo + i <= hi) map.set(lo + i, text);
        });
      } else {
        const base = utf16(range[3]!.slice(1, -1).replace(/\s/g, ""));
        for (let code = lo; code <= hi; code += 1) {
          map.set(code, base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + (code - lo)));
        }
      }
    }
  }
  return { width, map };
}

/** Resource names (/F1) to their ToUnicode maps, across the whole file. */
function fontMaps(objects: Map<number, PdfObject>): Map<string, Cmap> {
  const byObject = new Map<number, Cmap>();
  for (const [id, object] of objects) {
    const ref = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(object.dict)?.[1];
    const stream = ref ? objects.get(Number(ref))?.stream : null;
    if (stream) byObject.set(id, parseCmap(stream));
  }
  const byName = new Map<string, Cmap>();
  // shortcut: one name space for the whole file; PDFKit never reuses /F1 for two fonts.
  for (const object of objects.values()) {
    for (const fonts of object.dict.matchAll(/\/Font\s*<<([^<>]*)>>/g)) {
      for (const entry of fonts[1]!.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
        const cmap = byObject.get(Number(entry[2]));
        if (cmap) byName.set(entry[1]!, cmap);
      }
    }
  }
  return byName;
}

type Token = { kind: "num"; value: number } | { kind: "name"; value: string } | { kind: "str"; bytes: string } | { kind: "op"; value: string } | { kind: "open" } | { kind: "close" };

function* tokens(content: string): Generator<Token> {
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === "%") {
      while (i < content.length && content[i] !== "\n" && content[i] !== "\r") i += 1;
    } else if (ch === "[") {
      i += 1;
      yield { kind: "open" };
    } else if (ch === "]") {
      i += 1;
      yield { kind: "close" };
    } else if (ch === "<" && content[i + 1] === "<") {
      i += 2;
    } else if (ch === ">" && content[i + 1] === ">") {
      i += 2;
    } else if (ch === "<") {
      const end = content.indexOf(">", i);
      const hex = content.slice(i + 1, end < 0 ? undefined : end).replace(/[^0-9a-fA-F]/g, "");
      i = end < 0 ? content.length : end + 1;
      yield { kind: "str", bytes: Buffer.from(hex.length % 2 ? `${hex}0` : hex, "hex").toString("latin1") };
    } else if (ch === "(") {
      let depth = 1;
      let out = "";
      i += 1;
      while (i < content.length && depth > 0) {
        const c = content[i]!;
        if (c === "\\") {
          const next = content[i + 1] ?? "";
          const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
          if (/[0-7]/.test(next)) {
            const octal = /^[0-7]{1,3}/.exec(content.slice(i + 1))![0];
            out += String.fromCharCode(parseInt(octal, 8));
            i += 1 + octal.length;
          } else {
            out += escapes[next] ?? next;
            i += 2;
          }
          continue;
        }
        if (c === "(") depth += 1;
        if (c === ")") depth -= 1;
        if (depth > 0) out += c;
        i += 1;
      }
      yield { kind: "str", bytes: out };
    } else if (ch === "/") {
      const match = /^\/[^\s/<>[\]()%]*/.exec(content.slice(i, i + 128))![0];
      i += match.length;
      yield { kind: "name", value: match.slice(1) };
    } else if (/[-+.\d]/.test(ch)) {
      const match = /^[-+]?\d*\.?\d*/.exec(content.slice(i, i + 32))![0] || ch;
      i += match.length;
      yield { kind: "num", value: Number(match) || 0 };
    } else {
      const match = /^[^\s/<>[\]()%]+/.exec(content.slice(i, i + 32))?.[0] ?? ch;
      i += match.length;
      yield { kind: "op", value: match };
    }
  }
}

function decode(bytes: string, cmap: Cmap | undefined): string {
  if (!cmap) return bytes;
  let out = "";
  for (let i = 0; i + cmap.width <= bytes.length; i += cmap.width) {
    let code = 0;
    for (let b = 0; b < cmap.width; b += 1) code = (code << 8) | bytes.charCodeAt(i + b);
    out += cmap.map.get(code) ?? "";
  }
  return out;
}

function pageItems(content: string, fonts: Map<string, Cmap>, seq: { n: number }): Item[] {
  const items: Item[] = [];
  const stack: Matrix[] = [];
  let ctm: Matrix = IDENTITY;
  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;
  let font: Cmap | undefined;
  let operands: Array<Token | Token[]> = [];
  let array: Token[] | null = null;

  const nums = (count: number) => operands.slice(-count).map((t) => (!Array.isArray(t) && t.kind === "num" ? t.value : 0));
  const show = (parts: Token[]) => {
    let text = "";
    for (const part of parts) {
      if (part.kind === "str") text += decode(part.bytes, font);
      else if (part.kind === "num" && part.value <= -200) text += " "; // a gap wider than a fifth of an em
    }
    const at = multiply(tm, ctm);
    if (text.trim()) items.push({ x: at[4], y: at[5], seq: seq.n++, text });
  };

  for (const token of tokens(content)) {
    if (token.kind === "open") {
      array = [];
      continue;
    }
    if (token.kind === "close") {
      operands.push(array ?? []);
      array = null;
      continue;
    }
    if (array) {
      array.push(token);
      continue;
    }
    if (token.kind !== "op") {
      operands.push(token);
      continue;
    }
    switch (token.value) {
      case "q":
        stack.push(ctm);
        break;
      case "Q":
        ctm = stack.pop() ?? IDENTITY;
        break;
      case "cm":
        ctm = multiply(nums(6) as Matrix, ctm);
        break;
      case "BT":
        tm = tlm = IDENTITY;
        break;
      case "Tm":
        tm = tlm = nums(6) as Matrix;
        break;
      case "Td":
      case "TD": {
        const [tx, ty] = nums(2);
        tm = tlm = multiply([1, 0, 0, 1, tx!, ty!], tlm);
        break;
      }
      case "Tf": {
        const name = operands.find((t): t is Token => !Array.isArray(t) && t.kind === "name");
        font = name?.kind === "name" ? fonts.get(name.value) : undefined;
        break;
      }
      case "Tj":
      case "'":
      case '"': {
        const last = operands[operands.length - 1];
        if (last && !Array.isArray(last) && last.kind === "str") show([last]);
        break;
      }
      case "TJ": {
        const last = operands[operands.length - 1];
        if (Array.isArray(last)) show(last);
        break;
      }
    }
    operands = [];
  }
  return items;
}

function lines(items: Item[]): string[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x || a.seq - b.seq);
  const rows: Item[][] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0]!.y - item.y) <= 2) row.push(item);
    else rows.push([item]);
  }
  return rows.map((row) =>
    row
      .sort((a, b) => a.x - b.x || a.seq - b.seq)
      .map((item) => item.text.trim())
      // PDFKit breaks "Check-in" and "units/rooms" into separate runs; no space after the break.
      .reduce((line, text) => (!line ? text : /[-/]$/.test(line) ? line + text : `${line} ${text}`), "")
      .replace(/\s+/g, " "),
  );
}

/** The PDF's text, left column then right column, page by page. Never throws; "" when unreadable. */
export function pdfText(pdf: Buffer): string {
  try {
    const source = pdf.toString("latin1");
    if (!source.startsWith("%PDF")) return "";
    const objects = readObjects(source);
    const fonts = fontMaps(objects);
    const seq = { n: 0 };
    const pages: string[] = [];
    for (const object of objects.values()) {
      if (!/\/Type\s*\/Page(?![a-zA-Z])/.test(object.dict)) continue;
      const width = Number(/\/MediaBox\s*\[\s*[-\d.]+\s+[-\d.]+\s+([-\d.]+)/.exec(object.dict)?.[1] ?? 595);
      const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(object.dict)?.[1] ?? "";
      const content = [...contents.matchAll(/(\d+)\s+\d+\s+R/g)]
        .map((ref) => objects.get(Number(ref[1]))?.stream ?? "")
        .join("\n");
      const items = pageItems(content, fonts, seq);
      const left = items.filter((item) => item.x < width / 2);
      const right = items.filter((item) => item.x >= width / 2);
      pages.push([...lines(left), "", ...lines(right)].join("\n"));
    }
    return pages.join("\n\n").trim();
  } catch {
    return "";
  }
}
