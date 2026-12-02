// Quote PDF (A4), laid out like the old Express quote. No network or storage here.
// Imports use .ts extensions so `node --test` can load this file without a bundler.
import { join } from "node:path";
import PDFDocument from "pdfkit";
import { bahtText } from "./baht-text.ts";
import { COMPANIES } from "./companies.ts";
import { formatBaht, formatQuantity } from "./pricing.ts";
import type { ApprovedQuote } from "./admin.ts";

const FONT_DIR = join(process.cwd(), "assets", "fonts"); // traced into the function by next.config.js
const PAGE = { w: 595.28, h: 841.89 };
const M = 36;
const RIGHT = PAGE.w - M;
const BOTTOM = PAGE.h - 46; // the page number sits below this
const SIZE = 10;
const LINE = 16;

type Align = "left" | "right" | "center";
const COLS: { title: string; w: number; align: Align }[] = [
  { title: "ลำดับ", w: 30, align: "center" },
  { title: "รหัสสินค้า", w: 66, align: "left" },
  { title: "รายการ", w: 176, align: "left" },
  { title: "จำนวน", w: 46, align: "right" },
  { title: "หน่วย", w: 38, align: "center" },
  { title: "ราคา/หน่วย", w: 60, align: "right" },
  { title: "ส่วนลด %", w: 43, align: "right" },
  { title: "จำนวนเงิน", w: 64.28, align: "right" },
];

/**
 * The font engine has no Thai shaper: split SARA AM into NIKHAHIT + SARA AA and put the tone mark
 * after the NIKHAHIT, so the font's mark positioning stacks them correctly ("น้ำ").
 */
export function shapeThai(s: string): string {
  return s
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f\u200b]+/g, " ")
    .replace(/([\u0e48-\u0e4b]?)\u0e33/g, "\u0e4d$1\u0e32");
}

/** "2026-11-28" -> "28/11/2569" */
export function thaiDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y + 543}`;
}

const words = new Intl.Segmenter("th", { granularity: "word" });
const graphemes = new Intl.Segmenter("th", { granularity: "grapheme" });

export async function renderQuotePdf(q: ApprovedQuote): Promise<{ pdf: Buffer; pages: number }> {
  const regular = join(FONT_DIR, "Sarabun-Regular.ttf");
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    font: regular,
    bufferPages: true,
    info: { Title: q.quoteNo, Creator: "Thainair", Producer: "Thainair" },
  });
  doc.registerFont("R", regular);
  doc.registerFont("B", join(FONT_DIR, "Sarabun-Bold.ttf"));
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  type Opt = { font?: "R" | "B"; size?: number };
  const use = (o: Opt = {}) => doc.font(o.font ?? "R").fontSize(o.size ?? SIZE);
  const width = (s: string, o?: Opt) => use(o).widthOfString(shapeThai(s));
  const put = (s: string, x: number, y: number, o: Opt & { w?: number; align?: Align } = {}) => {
    if (!s) return;
    const free = o.w === undefined ? 0 : o.w - width(s, o);
    const dx = o.align === "right" ? free : o.align === "center" ? free / 2 : 0;
    use(o).text(shapeThai(s), x + dx, y, { lineBreak: false });
  };
  /** Thai has no spaces between words, so lines are broken at dictionary words. */
  const wrap = (s: string, w: number, o?: Opt): string[] => {
    const lines: string[] = [];
    let cur = "";
    const add = (part: string) => {
      if (cur && width(cur + part, o) > w) {
        lines.push(cur.trimEnd());
        cur = part.trimStart();
      } else cur += part;
    };
    for (const { segment } of words.segment(s.replace(/\s+/g, " ").trim())) {
      if (width(segment, o) <= w) add(segment);
      else for (const g of graphemes.segment(segment)) add(g.segment);
    }
    if (cur.trim()) lines.push(cur.trimEnd());
    return lines;
  };
  /** Shrinks one-line values (big amounts) to fit their column. */
  const fit = (s: string, w: number) => Math.max(5, Math.min(SIZE, (SIZE * w) / width(s)));
  const rule = (y: number, x1 = M, x2 = RIGHT) => doc.moveTo(x1, y).lineTo(x2, y).lineWidth(0.6).stroke();

  const issuer = q.issuerCompany ?? COMPANIES[q.issuer]; // quotes approved before the snapshot existed
  let y = 40;

  // ---- First page header ----
  put(issuer.name, M, y, { font: "B", size: 14 });
  y += 22;
  for (const line of [...wrap(issuer.address, RIGHT - M), issuer.phone]) {
    put(line, M, y);
    y += LINE;
  }
  y += 8;
  put("ใบเสนอราคา / QUOTATION", M, y, { font: "B", size: 16, w: RIGHT - M, align: "center" });
  y += 32;

  const infoX = 368;
  const leftW = infoX - M - 24;
  const infoTop = y;
  put("ถึง", M, y);
  y += LINE;
  const c = q.customer;
  for (const line of wrap(`${c.companyName}${c.branch ? ` (${c.branch})` : ""}`, leftW, { font: "B" })) {
    put(line, M, y, { font: "B" });
    y += LINE;
  }
  for (const line of wrap(c.address, leftW - 14)) {
    put(line, M + 14, y);
    y += LINE;
  }
  put(`โทร. ${c.phone}`, M, y);
  y += LINE;

  let iy = infoTop;
  const info: [string, string][] = [
    ["เลขที่ใบเสนอราคา", q.quoteNo],
    ["วันที่", thaiDate(q.quoteDate)],
    ["อ้างอิง", q.reference || "-"],
    ["ยืนราคา", `${q.validityDays} วัน จากวันที่ในใบเสนอราคา`],
    ["เงื่อนไขชำระเงิน", q.payment],
  ];
  for (const [label, value] of info) {
    const x = label === "ยืนราคา" ? infoX + 44 : infoX + 92;
    put(label, infoX, iy);
    for (const line of wrap(value, RIGHT - x)) {
      put(line, x, iy, { font: label === "เลขที่ใบเสนอราคา" ? "B" : "R" });
      iy += LINE;
    }
  }
  y = Math.max(y, iy) + 6;
  put("บริษัทฯ มีความยินดีที่จะเสนอราคาสินค้า ดังต่อไปนี้ :", M, y);
  y += LINE + 6;

  // ---- Table ----
  const tableHeader = () => {
    rule(y);
    let x = M;
    for (const col of COLS) {
      put(col.title, x + 2, y + 4, { font: "B", size: 9.5, w: col.w - 4, align: col.align });
      x += col.w;
    }
    y += 23;
    rule(y);
    y += 4;
  };
  const newPage = (withTable: boolean) => {
    doc.addPage({ size: "A4", margin: 0 });
    y = 36;
    put(issuer.name, M, y, { font: "B" });
    put(`ใบเสนอราคาเลขที่ ${q.quoteNo}`, M, y, { w: RIGHT - M, align: "right" });
    y += 24;
    if (withTable) tableHeader();
  };

  tableHeader();
  q.items.forEach((item, i) => {
    const cells: string[][] = [
      [String(i + 1)],
      wrap(item.code, COLS[1].w - 4),
      wrap(item.name, COLS[2].w - 6),
      [formatQuantity(item.quantity)],
      wrap(item.unit, COLS[4].w - 4),
      [formatBaht(item.unitPrice)],
      [item.discountPercent ? formatQuantity(item.discountPercent) : ""],
      [formatBaht(item.lineTotal)],
    ];
    const h = Math.max(...cells.map((l) => l.length)) * 14 + 3;
    if (y + h > BOTTOM) {
      rule(y);
      newPage(true);
    }
    let x = M;
    cells.forEach((lines, k) => {
      const col = COLS[k];
      const w = col.w - 4;
      const oneLine = k === 3 || k === 5 || k === 6 || k === 7;
      lines.forEach((line, n) => put(line, x + 2, y + n * 14, { w, align: col.align, size: oneLine && line ? fit(line, w) : SIZE }));
      x += col.w;
    });
    y += h;
  });
  rule(y);
  y += 8;

  // ---- Totals and signatures: kept together on one page ----
  const words_ = wrap(`(${bahtText(Math.round(q.total * 100))})`, 280, { font: "B" });
  const blockH = Math.max(3 * 18, words_.length * LINE) + 8 + LINE * 2 + 28 + 92;
  if (y + blockH > BOTTOM) newPage(false);
  const top = y;
  const totals: [string, number][] = [
    ["รวมเป็นเงิน", q.subtotal],
    ["จำนวนภาษีมูลค่าเพิ่ม 7.00%", q.vat],
    ["จำนวนเงินรวมทั้งสิ้น", q.total],
  ];
  totals.forEach(([label, value], i) => {
    const font = i === 2 ? "B" : "R";
    put(label, 340, y, { font });
    put(formatBaht(value), RIGHT - 102, y, { font, w: 100, align: "right" });
    y += 18;
  });
  rule(y, RIGHT - 90, RIGHT);
  rule(y + 2, RIGHT - 90, RIGHT);
  words_.forEach((line, i) => put(line, M, top + 36 - (words_.length - 1) * LINE + i * LINE, { font: "B" }));
  y = Math.max(y, top + words_.length * LINE) + 8;
  put("หมายเหตุ:", M, y);
  y += LINE + 4;
  put("ขอแสดงความนับถือ", M, y, { w: RIGHT - M, align: "center" });
  y += LINE + 34;
  const boxW = (RIGHT - M) / 3;
  ["ผู้เสนอราคา", "ผู้อนุมัติ", "ผู้สั่งซื้อ"].forEach((role, i) => {
    const x = M + i * boxW;
    rule(y, x + 18, x + boxW - 18);
    put(role, x, y + 6, { w: boxW, align: "center" });
    put("วันที่ ____/____/________", x, y + 26, { w: boxW, align: "center" });
  });

  const { count } = doc.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    doc.switchToPage(i);
    put(`หน้า ${i + 1}/${count}`, M, PAGE.h - 32, { size: 9, w: RIGHT - M, align: "right" });
  }
  doc.end();
  return { pdf: await done, pages: count };
}
