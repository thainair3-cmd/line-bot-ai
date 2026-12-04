// Copper pipe rules (Type K/L/M straight pipe vs coil vs fittings) and the staff "แก้ ... เป็น" command.
// Product rows copied from the real "สินค้า" sheet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchProducts, type Product } from "../lib/match.ts";
import { parseStaffOrder, splitStaffMessage } from "../lib/staff-parse.ts";
import { handleStaffText, staffNotUnderstood, type StaffDeps, type StaffDraft } from "../lib/staff.ts";
import { bookKey, type Book } from "../lib/customer-book.ts";

const P: Product[] = (
  [
    ["ST-001", "ท่อทองแดง K 3/8 x 0.89mm x 6M", "เส้น", 940],
    ["ST-002", "ท่อทองแดง K 1/2 x 1.24mm x 6m", "เส้น", 1700],
    ["ST-003", "ท่อทองแดง K 5/8 x 1.4mm x 6m", "เส้น", 2200],
    ["ST-012", "ท่อทองแดง L 3/8 x 0.76mm x 6m", "เส้น", 710],
    ["ST-013", "ท่อทองแดง L 1/2 x 0.89mm x 6m", "เส้น", 1130],
    ["ST-014", "ท่อทองแดง L 5/8 x 1.02mm x 6m", "เส้น", 1620],
    ["ST-024", "ท่อทองแดง M 1/2 x 0.51mm x 6m", "เส้น", 645],
    ["CO-003", "ท่อม้วนทองแดง เบอร์18 ขนาด 3/8 ความหนา 1.2mm ความยาว 15m", "ม้วน", 2519.3],
    ["CO-004", "ท่อม้วนทองแดง เบอร์18 ขนาด 1/2 ความหนา 1.2mm ความยาว 15m", "ม้วน", 3481],
    ["CO-017", "ท่อม้วนทองแดง เบอร์21 ขนาด 1/2 ความหนา 0.8mm ความยาว 15m", "ม้วน", 2430.8],
    ["CO-022", "ท่อม้วนทองแดง เบอร์22 ขนาด 1/2 ความหนา 0.7mm ความยาว 15m", "ม้วน", 2012.5],
    ["FT-003", 'ข้องอ 90° ทองแดง ขนาด 1/2"', "ตัว", 20],
    ["FT-033", 'ข้อต่อตรง ทองแดง ขนาด 1/2"', "ตัว", 18],
    ["FT-048", 'สามทาง ทองแดง ขนาด 1/2"', "ตัว", 70],
    ["FT-192", 'ยูเนี่ยน ทองแดง ขนาด 1/2"', "ตัว", 400],
    ["AF-1412", 'AEROFLEX:ฉนวนยางท่อ 1412 (หนา 1/4" ท่อ 1/2" ยาว 1.83ม.)', "เส้น", 44],
    ["AF-3412", 'AEROFLEX:ฉนวนยางท่อ 3412 (หนา 3/4" ท่อ 1/2" ยาว 1.83ม.)', "เส้น", 130],
    ["AF-AFSR12PP", 'AEROFLEX:ฉนวนยางม้วนเอ็กซ์ตร้า AFSR12PP (กว้าง 4 ฟุต หนา 1/2")', "ม้วน", 7520],
  ] as const
).map(([code, name, unit, price]) => ({ code, name, unit, price }));

const codes = (r: ReturnType<typeof matchProducts>) =>
  r.kind === "one" ? r.product.code : r.kind === "many" ? r.products.map((p) => p.code).join(",") : "none";

/** An order line as staff type it: query + quantity + unit -> product code(s). */
function order(text: string): string {
  const o = parseStaffOrder(text, P);
  assert.equal(o.items.length, 1, text);
  const i = o.items[0];
  return `${codes(matchProducts(i.query, P, i.unit))} x${i.quantity ?? "?"}`;
}

test("Type K: ท่อK / ท่อ K / ไทป์ K / ไทป K / type K / เค / K + ขนาด = ท่อเส้นตรง 6m", () => {
  assert.equal(order("ท่อK 1/2 10 เส้น"), "ST-002 x10");
  assert.equal(order("ท่อ K 1/2"), "ST-002 x?");
  assert.equal(order("ท่อK 1/2"), "ST-002 x?");
  assert.equal(order("ไทป์ K 1/2 10 เส้น"), "ST-002 x10");
  assert.equal(order("ไทป K1/2 10 เส้น"), "ST-002 x10");
  assert.equal(order("type K 1/2 3 เส้น"), "ST-002 x3");
  assert.equal(order("เค 3/8 5 เส้น"), "ST-001 x5");
  assert.equal(order("K 5/8 20 เส้น"), "ST-003 x20");
  assert.equal(order("L1/2 10 เส้น"), "ST-013 x10");
  assert.equal(order("ท่อทองแดง M 1/2 2 เส้น"), "ST-024 x2");
});

test("ท่อม้วนเฉพาะเมื่อบอก ม้วน / เบอร์ / หน่วยม้วน; หน่วยเส้นไม่เป็นท่อม้วน", () => {
  assert.equal(order("ท่อม้วน 1/2 2 ม้วน"), "CO-004,CO-017,CO-022 x2"); // asks which เบอร์
  assert.equal(order("ท่อม้วน เบอร์22 1/2 1 ม้วน"), "CO-022 x1");
  assert.equal(order("1/2 2 ม้วน"), "CO-004,CO-017,CO-022 x2");
  assert.equal(order("ท่อ 1/2 10 เส้น"), "ST-002,ST-013,ST-024 x10");
});

test('ขนาดอย่างเดียว -> ถาม (K / L / M / ม้วน) ไม่เดา; "ท่อ" ไม่เสนอ fitting', () => {
  assert.equal(order("1/2 10 เส้น"), "ST-002,ST-013,ST-024 x10");
  assert.equal(codes(matchProducts("1/2", P)), "ST-002,ST-013,ST-024,CO-004,CO-017,CO-022");
  assert.equal(codes(matchProducts("ท่อ 1/2", P)), "ST-002,ST-013,ST-024,CO-004,CO-017,CO-022");
  assert.equal(codes(matchProducts("ท่อแอร์ 1/2", P, "เส้น")), "ST-002,ST-013,ST-024");
});

test("fitting และ AEROFLEX ยังเหมือนเดิม", () => {
  assert.equal(order("ข้อต่อตรง 1/2 10 ตัว"), "FT-033 x10");
  assert.equal(order("ข้องอ 90 1/2 5 ตัว"), "FT-003 x5");
  assert.equal(order("สามทาง 4 หุน 2 ตัว"), "FT-048 x2");
  assert.equal(order("1/2 10 ตัว"), "FT-033,FT-048,FT-192 x10"); // pieces: fittings, not pipe
  assert.equal(order("ยาง 3/4 ท่อ 1/2 10 เส้น"), "AF-3412 x10");
  assert.equal(order("ยาง 1412 10 เส้น"), "AF-1412 x10");
  assert.equal(codes(matchProducts("ยางหุ้มท่อ 1/2", P, "เส้น")), "AF-1412,AF-3412");
  assert.equal(order("ฉนวนยางม้วน 1/2 1 ม้วน"), "AF-AFSR12PP x1");
  for (const p of P) assert.equal(codes(matchProducts(p.name, P)), p.code, p.name);
});

// ---- Staff: "แก้เป็น" / "แก้ 2 เป็น" ----

const U = "Ustaff";
const CUSTOMER = { companyName: "บริษัท ดุสิต ไฮท์ ทาวเวอร์ จำกัด", branch: "สำนักงานใหญ่", address: "1 ถ.สุขุมวิท 10110", phone: "02-111-2222" };

function setup() {
  const drafts = new Map<string, StaffDraft>();
  const book: Book = { [bookKey(CUSTOMER)]: { ...CUSTOMER, updatedAt: "" } };
  const deps: StaffDeps = {
    store: {
      isStaff: async () => true,
      addStaff: async () => {},
      removeStaff: async () => {},
      allowAttempt: async () => true,
      loadDraft: async (u) => drafts.get(u) ?? null,
      saveDraft: async (u, d) => void drafts.set(u, structuredClone(d)),
      claimDraft: async (u) => drafts.delete(u),
      loadBook: async () => book,
      saveBookEntry: async (k, e) => void (book[k] = e),
    },
    quotes: { nextQuoteSeq: async () => 1, saveApproved: async () => {}, getApproved: async () => null },
    products: async () => P,
    extract: async () => null,
    readOrder: async () => null,
    createPdf: async () => null,
    setupCode: "x",
    now: () => new Date("2026-12-04T07:05:00Z"),
  };
  const say = async (text: string) => ((await handleStaffText(U, text, deps)) ?? ["<null>"]).map(String).join("\n");
  const lines = () => drafts.get(U)!.items.map((i) => `${i.code} x${i.quantity}`);
  return { deps, drafts, say, lines };
}

test('"แก้เป็น ท่อK 1/2": แทนรายการเดียวในร่าง / แทนรายการที่บอทกำลังถาม', async () => {
  const t = setup();
  await t.say("ข้อต่อตรง 1/2 10 ตัว\nดุสิต");
  assert.deepEqual(t.lines(), ["FT-033 x10"]);
  assert.match(await t.say("แก้เป็น ท่อK 1/2"), /ท่อทองแดง K 1\/2 x 1\.24mm x 6m/);
  assert.deepEqual(t.lines(), ["ST-002 x10"]);
  await t.say("เปลี่ยนเป็น L 1/2 20 เส้น");
  assert.deepEqual(t.lines(), ["ST-013 x20"]);

  // The bot is asking which product: "แก้เป็น" answers that question.
  const q = setup();
  assert.match(await q.say("1/2 10 เส้น\nดุสิต"), /“1\/2” มีหลายรายการค่ะ/);
  await q.say("แก้เป็น ท่อK 1/2");
  assert.deepEqual(q.lines(), ["ST-002 x10"]);
  assert.equal(q.drafts.get(U)!.pending.length, 0);
});

test('"แก้ 2 เป็น K 3/8": แทนบรรทัดที่ 2 คงจำนวนเดิม / หลายรายการไม่บอกบรรทัด -> ถาม', async () => {
  const t = setup();
  await t.say("L 1/2 10 เส้น\nL 5/8 20 เส้น\nดุสิต");
  assert.deepEqual(t.lines(), ["ST-013 x10", "ST-014 x20"]);
  await t.say("ส่วนลด 2=5%");
  await t.say("แก้ 2 เป็น K 3/8");
  assert.deepEqual(t.lines(), ["ST-013 x10", "ST-001 x20"]);
  assert.equal(t.drafts.get(U)!.items[1].discountPercent, 5);
  await t.say("แก้รายการที่ 1 เป็น เค 1/2 3 เส้น");
  assert.deepEqual(t.lines(), ["ST-002 x3", "ST-001 x20"]);

  assert.match(await t.say("แก้เป็น K 5/8"), /ร่างมี 2 รายการค่ะ จะแก้บรรทัดไหนคะ ตัวอย่าง: แก้ 2 เป็น K 5\/8/);
  assert.match(await t.say("แก้ 5 เป็น K 5/8"), /ไม่มีรายการที่ 5/);
  assert.deepEqual(t.lines(), ["ST-002 x3", "ST-001 x20"]);

  // Several matches: asks, then the choice goes back on the same line.
  assert.match(await t.say("แก้ 1 เป็น ท่อม้วน 1/2"), /มีหลายรายการค่ะ[\s\S]*เบอร์18/);
  await t.say("3");
  assert.deepEqual(t.lines(), ["CO-022 x3", "ST-001 x20"]);
  assert.deepEqual(splitStaffMessage("แก้ 2 เป็น K 3/8 วู่จิน อนุมัติ").commands.map((c) => c.name), ["แก้รายการ", "บริษัท", "อนุมัติ"]);
});

test("ข้อความที่ไม่เข้าใจระหว่างมีร่าง -> ไม่ตอบ DEFAULT_REPLY แต่บอกว่าร่างยังอยู่และถามต่อ", async () => {
  const t = setup();
  assert.equal(await staffNotUnderstood(U, t.deps), null); // no draft: normal reply
  await t.say("1/2 10 เส้น\nดุสิต");
  const r = (await staffNotUnderstood(U, t.deps))!.join("\n");
  assert.match(r, /^ยังไม่เข้าใจข้อความนี้ค่ะ ร่างใบเสนอราคายังอยู่/);
  assert.match(r, /“1\/2” มีหลายรายการค่ะ/);
});
