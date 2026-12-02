import { inflateSync } from "node:zlib";
import { test } from "node:test";
import assert from "node:assert/strict";
import { bahtText } from "../lib/baht-text.ts";
import { renderQuotePdf, shapeThai, thaiDate } from "../lib/quote-pdf.ts";
import { hashToken, newToken, serveQuotePdf, type QuoteLinkStore } from "../lib/quote-link.ts";
import { calcQuote } from "../lib/pricing.ts";
import { COMPANIES } from "../lib/companies.ts";
import type { ApprovedQuote } from "../lib/admin.ts";

test("จำนวนเงินเป็นตัวอักษรไทย", () => {
  const cases: [number, string][] = [
    [2492993, "สองหมื่นสี่พันเก้าร้อยยี่สิบเก้าบาทเก้าสิบสามสตางค์"],
    [100000, "หนึ่งพันบาทถ้วน"],
    [2100, "ยี่สิบเอ็ดบาทถ้วน"],
    [10101, "หนึ่งร้อยเอ็ดบาทหนึ่งสตางค์"],
    [100, "หนึ่งบาทถ้วน"],
    [1000, "สิบบาทถ้วน"],
    [1111, "สิบเอ็ดบาทสิบเอ็ดสตางค์"],
    [50, "ห้าสิบสตางค์"],
    [0, "ศูนย์บาทถ้วน"],
    [172155510, "หนึ่งล้านเจ็ดแสนสองหมื่นหนึ่งพันห้าร้อยห้าสิบห้าบาทสิบสตางค์"],
    [100000100, "หนึ่งล้านเอ็ดบาทถ้วน"],
    [2100000000, "ยี่สิบเอ็ดล้านบาทถ้วน"],
  ];
  for (const [satang, text] of cases) assert.equal(bahtText(satang), text);
});

function makeQuote(n: number, name = (k: number) => `ท่อทองแดง L 1/2 x 0.${k}mm x 6m`): ApprovedQuote {
  const items = Array.from({ length: n }, (_, k) => ({
    code: `ST-${k + 1}`,
    name: name(k),
    unit: "เส้น",
    quantity: 10,
    unitPrice: 1130,
    discountPercent: k % 2 ? 20 : 0,
  }));
  const q = calcQuote(items);
  return {
    quoteNo: "BQ6911-0001",
    requestId: "QR-1",
    shortId: 1,
    userId: "U1",
    issuer: "wujin",
    issuerLabel: "วู่จิน",
    issuerCompany: COMPANIES.wujin,
    customer: { companyName: "บริษัท ทดสอบน้ำ จำกัด", branch: "สำนักงานใหญ่", address: "1 ถ.สุขุมวิท กรุงเทพฯ 10110", phone: "02-111-2222" },
    items: items.map((i, k) => ({ ...i, lineTotal: q.lineTotals[k] / 100 })),
    subtotal: q.subtotal / 100,
    vat: q.vat / 100,
    total: q.total / 100,
    reference: "",
    quoteDate: "2026-11-28",
    validityDays: 3,
    payment: "เงินสด",
    approvedAt: "2026-11-28T05:00:00Z",
  };
}

test("PDF 3 รายการ = 1 หน้า, 40 รายการ = 2 หน้า, ชื่อยาวมากขึ้นหน้าใหม่ได้", async () => {
  const small = await renderQuotePdf(makeQuote(3));
  assert.equal(small.pages, 1);
  assert.equal(small.pdf.subarray(0, 5).toString(), "%PDF-");
  assert.match(small.pdf.toString("latin1"), /FontFile2/); // font embedded
  assert.equal((await renderQuotePdf(makeQuote(40))).pages, 2);
  assert.ok((await renderQuotePdf(makeQuote(40, () => "ฉนวนยางแผ่นตัดสำเร็จ".repeat(8)))).pages > 2);
});

test("PDF ของใบที่อนุมัติก่อนมี issuerCompany ใช้ข้อมูลจาก companies.ts", async () => {
  const { issuerCompany: _, ...old } = makeQuote(1);
  assert.equal((await renderQuotePdf(old as ApprovedQuote)).pages, 1);
});

test("วันที่ พ.ศ. และการเรียงสระอำ + วรรณยุกต์", () => {
  assert.equal(thaiDate("2026-11-28"), "28/11/2569");
  assert.equal(shapeThai("น้ำ"), "นํ้า");
  assert.equal(shapeThai("จำกัด"), "จํากัด");
});

test("ลิงก์ PDF: token ถูก / ผิด / หมดอายุ / ระบบล่ม", async () => {
  const token = newToken();
  const expired = newToken();
  const db = new Map([[hashToken(token), "BQ6911-0001"]]);
  const lookups: string[] = [];
  const store: QuoteLinkStore = {
    getQuoteNo: async (h) => (lookups.push(h), db.get(h) ?? null),
    openPdf: async () => new TextEncoder().encode("%PDF-1.3"),
  };
  const ok = await serveQuotePdf(token, store);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "application/pdf");
  assert.match(ok.headers.get("content-disposition")!, /filename="BQ6911-0001\.pdf"/);
  assert.match(ok.headers.get("cache-control")!, /no-store/);
  assert.equal(await ok.text(), "%PDF-1.3");

  const gone = await serveQuotePdf(expired, store);
  assert.equal(gone.status, 404);
  assert.match(gone.headers.get("content-type")!, /text\/html/);
  assert.match(await gone.text(), /หมดอายุ/);

  lookups.length = 0;
  for (const bad of ["", "abc", "../../etc", `${token}x`]) assert.equal((await serveQuotePdf(bad, store)).status, 404);
  assert.equal(lookups.length, 0); // malformed tokens never reach Redis

  const down = { ...store, getQuoteNo: async () => Promise.reject(new Error("down")) };
  assert.equal((await serveQuotePdf(token, down)).status, 503);
  assert.equal((await serveQuotePdf(token, { ...store, openPdf: async () => null })).status, 503);
});

/** Number of glyph runs drawn on the pages (each piece of text is one BT...ET block). */
function textBlocks(pdf: Buffer): number {
  let n = 0;
  for (let at = pdf.indexOf("stream\n"); at >= 0; at = pdf.indexOf("stream\n", at + 7)) {
    try {
      n += (inflateSync(pdf.subarray(at + 7)).toString("latin1").match(/\bBT\b/g) ?? []).length;
    } catch {}
  }
  return n;
}

test("PDF ไม่มีเบอร์ -> ไม่มีบรรทัดโทร", async () => {
  const q = makeQuote(1);
  const withPhone = textBlocks((await renderQuotePdf(q)).pdf);
  const without = textBlocks((await renderQuotePdf({ ...q, customer: { ...q.customer, phone: "" } })).pdf);
  assert.ok(without > 10);
  assert.equal(withPhone - without, 1);
});
