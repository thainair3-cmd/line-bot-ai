import { test } from "node:test";
import assert from "node:assert/strict";
import { handleStaffRegistration, handleStaffText, addStaffItems, type StaffDeps, type StaffDraft, type StaffStore } from "../lib/staff.ts";
import { bookKey, normalizeCompany, searchBook, type Book } from "../lib/customer-book.ts";
import { splitStaffMessage, parseStaffOrder } from "../lib/staff-parse.ts";
import type { ApprovedQuote, PushMessage } from "../lib/admin.ts";
import type { Customer } from "../lib/checkout.ts";
import type { Product } from "../lib/match.ts";

const NOW = new Date("2026-11-28T05:00:00Z");
const CODE = "s3cret-42";
const U = "Ustaff1";
const PRODUCTS: Product[] = [
  { code: "ST-013", name: "ท่อทองแดง L 1/2 x 0.89mm x 6m", unit: "เส้น", price: 1130 },
  { code: "ST-014", name: "ท่อทองแดง L 5/8 x 1.02mm x 6m", unit: "เส้น", price: 1620 },
  { code: "ST-015", name: "ท่อทองแดง L 3/4 x 1.07mm x 6m", unit: "เส้น", price: 2000 },
  { code: "ST-024", name: "ท่อทองแดง M 1/2 x 0.51mm x 6m", unit: "เส้น", price: 645 },
  { code: "AF-3438", name: 'AEROFLEX:ฉนวนยางท่อ 3438 (หนา 3/4" ท่อ 3/8" ยาว 1.83ม.)', unit: "เส้น", price: 120 },
];
const cust = (companyName: string, branch = ""): Customer => ({ companyName, branch, address: "1 ถ.สุขุมวิท เขตวัฒนา กรุงเทพฯ 10110", phone: "02-111-2222" });
const DUSIT = cust("บริษัท ดุสิต ไฮท์ ทาวเวอร์ จำกัด", "สำนักงานใหญ่");

function setup(customers: Customer[] = [DUSIT], opts: { pdfFails?: boolean; code?: string } = { code: CODE }) {
  const staff = new Set<string>();
  const drafts = new Map<string, StaffDraft>();
  const book: Book = Object.fromEntries(customers.map((c) => [bookKey(c), { ...c, updatedAt: "" }]));
  const approved: ApprovedQuote[] = [];
  let attempts = 0;
  let seq = 0;
  const store: StaffStore = {
    isStaff: async (u) => staff.has(u),
    addStaff: async (u) => void staff.add(u),
    removeStaff: async (u) => void staff.delete(u),
    allowAttempt: async () => ++attempts <= 10,
    loadDraft: async (u) => drafts.get(u) ?? null,
    saveDraft: async (u, d) => void drafts.set(u, structuredClone(d)),
    claimDraft: async (u) => drafts.delete(u),
    loadBook: async () => book,
    saveBookEntry: async (key, entry, oldKey) => {
      if (oldKey) delete book[oldKey];
      book[key] = entry;
    },
  };
  const deps: StaffDeps = {
    store,
    quotes: {
      nextQuoteSeq: async () => ++seq,
      saveApproved: async (q) => void approved.push(q),
      getApproved: async (no) => approved.find((q) => q.quoteNo === no) ?? null,
    },
    products: async () => PRODUCTS,
    extract: async () => null, // Gemini unavailable: rules only
    readOrder: async () => null,
    createPdf: async () => (opts.pdfFails ? null : "https://bot.test/api/quote/t1"),
    setupCode: opts.code,
    now: () => NOW,
  };
  const raw = (text: string, user = U) => handleStaffText(user, text, deps);
  const say = async (text: string, user = U) => textOf(await raw(text, user));
  return { deps, staff, drafts, book, approved, raw, say, opts, draft: (u = U) => drafts.get(u)! };
}
const textOf = (m: PushMessage[] | null) => (m ?? ["<null>"]).map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");

const THREE = "L 1/2\nL 5/8\nL 3/4\nอย่างละ 30 เส้น";

test("ลงทะเบียนพนักงาน: รหัสผิด / ไม่มี env / ถูก / เดาหลายครั้ง / ยกเลิก", async () => {
  const t = setup();
  assert.deepEqual(await handleStaffRegistration(U, "ลงทะเบียนพนักงาน wrong", t.deps), ["รหัสไม่ถูกต้องค่ะ"]);
  assert.equal(t.staff.size, 0);
  assert.deepEqual(await handleStaffRegistration(U, `ลงทะเบียนพนักงาน ${CODE}`, t.deps), ["ลงทะเบียนพนักงานเรียบร้อยค่ะ"]);
  assert.ok(t.staff.has(U));
  assert.equal(await handleStaffRegistration(U, "สวัสดีค่ะ", t.deps), null);
  assert.equal(await t.say("ยกเลิกพนักงาน"), "ยกเลิกพนักงานเรียบร้อยค่ะ");
  assert.equal(t.staff.size, 0);

  const noEnv = setup([], {});
  assert.deepEqual(await handleStaffRegistration(U, "ลงทะเบียนพนักงาน x", noEnv.deps), ["รหัสไม่ถูกต้องค่ะ"]);
  for (let i = 0; i < 12; i++) await handleStaffRegistration(U, "ลงทะเบียนพนักงาน x", t.deps);
  assert.deepEqual(await handleStaffRegistration(U, `ลงทะเบียนพนักงาน ${CODE}`, t.deps), ["รหัสไม่ถูกต้องค่ะ"]);
});

test("สมุดรายชื่อ: normalize และค้นหาแบบคล้าย", () => {
  assert.equal(normalizeCompany("บริษัท ดุสิต ไฮท์ จำกัด"), normalizeCompany("บจก.ดุสิตไฮท์"));
  assert.equal(normalizeCompany("ABC Co., Ltd."), normalizeCompany("abc"));
  assert.equal(normalizeCompany("ร้านแอร์ดี"), "แอร์ดี");
  const book: Book = Object.fromEntries([DUSIT, cust("บจก. เอสเคแอร์"), cust("หจก. เอสเคเย็น")].map((c) => [bookKey(c), { ...c, updatedAt: "" }]));
  assert.deepEqual(searchBook("ดุสิต", "", book), { keys: [bookKey(DUSIT)], sure: true });
  assert.deepEqual(searchBook("ดุสิด ไฮท์ ทาวเวอ", "", book), { keys: [bookKey(DUSIT)], sure: false }); // typo
  assert.equal(searchBook("เอสเค", "", book).keys.length, 2);
  assert.equal(searchBook("สยามคูลลิ่ง", "", book).keys.length, 0);
  assert.notEqual(bookKey(cust("เอ", "สาขา 2")), bookKey(cust("เอ", "สำนักงานใหญ่")));
});

test("แยกคำสั่งพนักงาน", () => {
  const split = (t: string) => {
    const r = splitStaffMessage(t);
    return [...r.commands.map((c) => c.text), ...(r.rest ? [`> ${r.rest}`] : [])];
  };
  const three = ["ส่วนลด ทั้งหมด=10%", "บริษัท เครื่องเย็น", "อนุมัติ"];
  assert.deepEqual(split(three.join(" ")), three);
  assert.deepEqual(split(three.join("\n")), three);
  assert.deepEqual(split("ส่วนลด 1-2=23%\n3=43%"), ["ส่วนลด 1-2=23% 3=43%"]);
  assert.deepEqual(split("อ้างอิง โครงการ ราคา พิเศษ บริษัท วู่จิน อนุมัติ"), ["อ้างอิง โครงการ ราคา พิเศษ", "บริษัท วู่จิน", "อนุมัติ"]);
  for (const chat of ["ราคา L 1/2 เท่าไหร่", "ดูราคาท่อให้หน่อย", "ส่วนลดมีไหม", "บริษัท เครื่องเย็นสยาม จำกัด", "ยกเลิกออเดอร์ได้ไหม", "ลูกค้าถามว่าส่งกี่วัน"]) {
    assert.equal(splitStaffMessage(chat).commands.length, 0, chat);
  }
});

test('"อย่างละ 30 เส้น" 3 รายการ รายการละ 30 + ลูกค้าเก่าพิมพ์ชื่อไม่ครบ', async () => {
  const t = setup();
  const r = await t.say(`${THREE}\nบจก. ดุสิต`);
  assert.match(r, /^📝 ร่างใบเสนอราคา\nลูกค้า: บริษัท ดุสิต ไฮท์ ทาวเวอร์ จำกัด \(สำนักงานใหญ่\)\nที่อยู่: 1 ถ\.สุขุมวิท/);
  assert.match(r, /โทร: 02-111-2222\nบริษัทผู้ออกใบ: ยังไม่เลือก/);
  assert.deepEqual(t.draft().items.map((i) => [i.code, i.quantity]), [["ST-013", 30], ["ST-014", 30], ["ST-015", 30]]);
  assert.match(r, /รวมเป็นเงิน 142,500\.00 บาท\nVAT 7% 9,975\.00 บาท\nรวมทั้งสิ้น 152,475\.00 บาท/);
  assert.match(r, /คำสั่ง: .*อนุมัติ/);

  const inline = parseStaffOrder("L 1/2, L 5/8 กับ L 3/4 อย่างละ 30 เส้น", PRODUCTS);
  assert.deepEqual(inline.items.map((i) => i.quantity), [30, 30, 30]);
  const mixed = parseStaffOrder("L 1/2 5 เส้น\nL 5/8\nอย่างละ 30 เส้น\nดุสิต", PRODUCTS);
  assert.deepEqual(mixed.items.map((i) => i.quantity), [5, 30]);
  assert.deepEqual(mixed.names, ["ดุสิต"]);
  assert.deepEqual(parseStaffOrder("L 1/2 5 เส้น\nสยามคูลลิ่ง สาขา 2", PRODUCTS).names, ["สยามคูลลิ่ง สาขา 2"]);
});

test("ไม่มีชื่อลูกค้า -> ถาม แล้วตอบชื่อ", async () => {
  const t = setup();
  assert.match(await t.say("L 1/2 10 เส้น"), /ออกใบในนามลูกค้ารายไหนคะ/);
  assert.match(await t.say("ดุสิต"), /ลูกค้า: บริษัท ดุสิต ไฮท์/);
  assert.equal(t.draft().items[0].quantity, 10);
});

test("ลูกค้าใหม่: ถามเฉพาะข้อที่ขาด บันทึกสมุด แล้วแก้ลูกค้าไม่สร้างซ้ำ", async () => {
  const t = setup([]);
  assert.match(await t.say("L 1/2 10 เส้น\nบจก. สยามคูลลิ่ง"), /ลูกค้าใหม่ “บจก\. สยามคูลลิ่ง”.*รบกวนแจ้งที่อยู่ และ เบอร์โทร/);
  assert.match(await t.say("99/1 ถ.พระราม 2 เขตบางขุนเทียน กรุงเทพฯ 10150"), /\nรบกวนแจ้งเบอร์โทรค่ะ \(ถ้าไม่มี พิมพ์ ไม่มี\)$/);
  assert.equal(Object.keys(t.book).length, 0);
  assert.match(await t.say("081-234-5678"), /บันทึกลูกค้าใหม่.*\n\n📝/);
  assert.equal(t.book["สยามคูลลิ่ง"].phone, "081-234-5678");

  assert.match(await t.say("แก้ลูกค้า"), /ข้อมูลลูกค้าปัจจุบัน/);
  assert.match(await t.say("เบอร์ 02-999-8888"), /แก้ข้อมูลลูกค้า[\s\S]*โทร: 02-999-8888/);
  await t.say("แก้ลูกค้า บริษัท สยามคูลลิ่งเซอร์วิส จำกัด");
  assert.deepEqual(Object.keys(t.book), ["สยามคูลลิ่งเซอร์วิส"]);
  assert.equal(t.draft().customer!.phone, "02-999-8888");

  const all = setup([]);
  assert.match(await all.say("L 1/2 10 เส้น\nบจก. ใหม่มาก\n99/1 ถ.พระราม 2 เขตบางขุนเทียน 10150\nโทร 081-234-5678"), /📝/);
  assert.equal(all.book["ใหม่มาก"].address, "99/1 ถ.พระราม 2 เขตบางขุนเทียน 10150");
  assert.match(await all.say("รายชื่อลูกค้า"), /^รายชื่อลูกค้า 1 ราย\n1\. บจก\. ใหม่มาก$/);
});

test("เจอหลายราย -> เลือกหมายเลข / 0 = ลูกค้าใหม่ / ชื่อพิมพ์ผิดให้ยืนยันก่อน", async () => {
  const many = [cust("บจก. เอสเคแอร์"), cust("หจก. เอสเคเย็น")];
  const t = setup(many);
  const r = await t.say("L 1/2 10 เส้น\nร้านเอสเค");
  assert.match(r, /คือลูกค้ารายไหนคะ[\s\S]*1\) บจก\. เอสเคแอร์\n2\) หจก\. เอสเคเย็น/);
  assert.match(await t.say("2"), /ลูกค้า: หจก\. เอสเคเย็น/);

  const n = setup(many);
  await n.say("L 1/2 10 เส้น\nร้านเอสเค");
  assert.match(await n.say("0"), /ลูกค้าใหม่/);

  const typo = setup();
  assert.match(await typo.say("ลูกค้า ดุสิด ไฮท์ ทาวเวอ"), /1\) บริษัท ดุสิต/);
  assert.match(await typo.say("1"), /ลูกค้า: บริษัท ดุสิต/);
});

test("สินค้าหลายตัวเลือก และไม่ระบุจำนวน", async () => {
  const t = setup();
  assert.match(await t.say("ท่อ 1/2 10 เส้น\nดุสิต"), /มีหลายรายการ[\s\S]*1\) ท่อทองแดง L/);
  assert.match(await t.say("2"), /ท่อทองแดง M 1\/2[\s\S]*10 เส้น/);
  assert.match(await t.say("เพิ่ม L 5/8"), /จำนวนเท่าไหร่/);
  assert.match(await t.say("อนุมัติ"), /ยังไม่ครบ/);
  assert.match(await t.say("7 เส้น"), /7 เส้น × 1,620\.00/);
});

test("ส่วนลด + บริษัท + อนุมัติ ในข้อความเดียว -> BQ + Flex พร้อมลิงก์ PDF", async () => {
  for (const text of ["ส่วนลด ทั้งหมด=10% บริษัท เครื่องเย็น อนุมัติ", "อนุมัติ\nบริษัท เครื่องเย็น\nส่วนลด ทั้งหมด=๑๐%"]) {
    const t = setup();
    await t.say(`${THREE}\nดุสิต`);
    const reply = await t.raw(text);
    assert.equal(reply!.length, 1);
    const card = reply![0];
    assert.ok(typeof card !== "string" && card.type === "flex");
    for (const part of ["BQ6911-0001", "บริษัท ดุสิต ไฮท์ ทาวเวอร์ จำกัด", "137,227.50 บาท", "เปิดใบเสนอราคา", "https://bot.test/api/quote/t1"]) {
      assert.ok(JSON.stringify(card).includes(part), part);
    }
    assert.equal(t.approved[0].issuer, "kreungyen");
    assert.equal(t.approved[0].subtotal, 128250); // 142,500 × 0.9
    assert.equal(t.drafts.size, 0);
    assert.match(await t.say("อนุมัติ"), /ยังไม่มีร่าง/); // cannot be approved twice
    assert.equal(t.approved.length, 1);
  }
});

test("รายการ + ลูกค้า + คำสั่ง + อนุมัติ ทั้งหมดในข้อความเดียว", async () => {
  const t = setup();
  await t.raw(`${THREE}\nลูกค้า ดุสิต\nอ้างอิง PO-9\nบริษัท วู่จิน อนุมัติ`);
  assert.equal(t.approved[0].reference, "PO-9");
  assert.equal(t.approved[0].items.length, 3);
});

test("อนุมัติโดยไม่เลือกบริษัท / คำสั่งผิด -> ไม่ทำอะไรเลย บอกคำสั่งที่ผิด", async () => {
  const t = setup();
  await t.say(`${THREE}\nดุสิต`);
  assert.match(await t.say("อนุมัติ"), /^ยังไม่ได้เลือกบริษัทผู้ออกใบ/);
  const current = () => {
    const { retry: _, ...d } = structuredClone(t.draft());
    return d;
  };
  const before = current();
  const cases: [string, RegExp][] = [
    ["ส่วนลด ทั้งหมด=10% อนุมัติ", /ผิดที่คำสั่ง "อนุมัติ"[\s\S]*ยังไม่ได้เลือกบริษัท/],
    ["บริษัท วู่จิน ส่วนลด 9=10% อนุมัติ", /ผิดที่คำสั่ง "ส่วนลด 9=10%"/],
    ["บริษัท วู่จิน ส่วนลดด 1=10% อนุมัติ", /ผิดที่คำสั่ง "บริษัท วู่จิน ส่วนลดด 1=10%"/],
    ["บริษัท วู่จิน\nลดราคา 10%\nอนุมัติ", /ผิดที่คำสั่ง "ลดราคา 10%"/],
    ["บริษัท วู่จินน\nอนุมัติ", /ผิดที่คำสั่ง/],
    ["บริษัท วู่จิน เพิ่ม Z 9/16 5 เส้น อนุมัติ", /ผิดที่คำสั่ง "เพิ่ม Z 9\/16 5 เส้น"/],
    ["บริษัท วู่จิน ลบ 7 อนุมัติ", /ไม่มีรายการที่ 7/],
    ["บริษัท วู่จิน อนุมัติ ยกเลิก", /ผิดที่คำสั่ง "ยกเลิก"/],
    ["บริษัท วู่จิน อนุมัติ เลย ทันที", /ผิดที่คำสั่ง "อนุมัติ เลย ทันที"/],
  ];
  for (const [text, expected] of cases) {
    const r = await t.say(text);
    assert.match(r, expected, text);
    assert.match(r, /ยังไม่ได้ทำคำสั่งใด/, text);
    assert.deepEqual(current(), before, text);
  }
  assert.equal(t.approved.length, 0);
});

test("เพิ่ม ลบ ราคา จำนวน ดู ยกเลิก (เลขบรรทัดอ้างตามร่างที่แสดง)", async () => {
  const t = setup();
  await t.say(`${THREE}\nดุสิต`);
  await t.say("ลบ 1 ราคา 3=1,200 จำนวน 2=50 เพิ่ม AF-3438 100 เส้น");
  assert.deepEqual(t.draft().items.map((i) => [i.code, i.quantity, i.unitPrice]), [["ST-014", 50, 1620], ["ST-015", 30, 1200], ["AF-3438", 100, 120]]);
  assert.match(await t.say("ดู"), /1,200\.00 \(เดิม 2,000\.00\)/);
  assert.match(await t.say("ลบ 1 ลบ 2"), /AEROFLEX/);
  assert.equal(t.draft().items.length, 1);
  assert.equal(await t.say("ยกเลิก"), "ทิ้งร่างใบเสนอราคาแล้วค่ะ");
  assert.equal(t.drafts.size, 0);
});

test("รายการใหม่ + ลูกค้าใหม่ ขณะมีร่างเดิม -> ถามก่อนทิ้ง, ลูกค้าเดิม -> เพิ่มในร่าง", async () => {
  const t = setup([DUSIT, cust("บจก. เอสเคแอร์")]);
  await t.say("L 1/2 10 เส้น\nดุสิต");
  await t.say("L 5/8 5 เส้น\nดุสิต");
  assert.equal(t.draft().items.length, 2);
  assert.match(await t.say("L 3/4 1 เส้น\nเอสเคแอร์"), /จะทิ้งร่างเดิม/);
  assert.match(await t.say("บริษัท วู่จิน อนุมัติ"), /ทิ้ง \/ เก็บ/);
  assert.match(await t.say("เก็บ"), /ดุสิต/);
  assert.equal(t.draft().items.length, 2);
  await t.say("L 3/4 1 เส้น\nเอสเคแอร์");
  assert.match(await t.say("ทิ้ง"), /ลูกค้า: บจก\. เอสเคแอร์/);
  assert.deepEqual(t.draft().items.map((i) => i.code), ["ST-015"]);
});

test("คำถามทั่วไประหว่างทำร่าง -> ส่งต่อให้ตอบปกติ ร่างไม่หาย", async () => {
  const t = setup([]);
  await t.say("L 1/2 10 เส้น\nบจก. สยามคูลลิ่ง"); // waiting for address
  const before = structuredClone(t.draft());
  for (const q of ["ส่งต่างจังหวัดไหม", "ราคา L 5/8 เท่าไหร่", "L 1/2 มีของไหมคะ", "สวัสดีค่ะ"]) assert.equal(await t.raw(q), null, q);
  assert.deepEqual(t.draft(), before);
});

test("ร่างแยกกันคนละพนักงาน, PDF ไม่สำเร็จยังอนุมัติและสร้างใหม่ได้, Gemini อ่านรายการแทน", async () => {
  const t = setup([DUSIT], { pdfFails: true });
  await t.say("L 1/2 10 เส้น\nดุสิต");
  assert.match(await t.say("ดู", "Ustaff2"), /ยังไม่มีร่าง/);
  assert.match(await t.say("บริษัท วู่จิน อนุมัติ"), /อนุมัติ BQ6911-0001 แล้วค่ะ แต่สร้าง PDF ไม่สำเร็จ/);
  t.opts.pdfFails = false;
  assert.match(await t.say("pdf BQ6911-0001"), /เปิดใบเสนอราคา/);
  assert.match(textOf(await addStaffItems(U, "ครึ่งนิ้วแบบแอล สิบ\nดุสิต", [{ query: "L 1/2", quantity: 10 }], t.deps)), /ดุสิต ไฮท์[\s\S]*10 เส้น/);
});

test('เลือกบริษัทแบบสั้น: "วู่จิน" / "วู่จิน อนุมัติ" / รวมกับคำสั่งอื่น', async () => {
  for (const [text, issuer, subtotal] of [
    ["วู่จิน อนุมัติ", "wujin", 142500],
    ["อนุมัติ เครื่องเย็น", "kreungyen", 142500],
    ["ส่วนลด ทั้งหมด=10% วู่จิน อนุมัติ", "wujin", 128250],
    ["ส่วนลด ทั้งหมด=10%\nเครื่องเย็นค่ะ\nอนุมัติ", "kreungyen", 128250],
    ["บริษัท วู่จิน อนุมัติ", "wujin", 142500],
  ] as const) {
    const t = setup();
    await t.say(`${THREE}\nดุสิต`);
    assert.match(await t.say(text), /เปิดใบเสนอราคา/, text);
    assert.equal(t.approved[0].issuer, issuer, text);
    assert.equal(t.approved[0].subtotal, subtotal, text);
  }
  const t = setup();
  await t.say(`${THREE}\nดุสิต`);
  assert.match(await t.say("เครื่องเย็น"), /บริษัทผู้ออกใบ: เครื่องเย็น/);
  assert.match(await t.say("วู่จิน"), /บริษัทผู้ออกใบ: วู่จิน/);
  assert.match(await t.say("วู่จิน เครื่องเย็น อนุมัติ"), /บริษัทเดียว/);
  assert.equal(await t.raw("วู่จิน อยู่ที่ไหน"), null); // a question, not a choice
  assert.equal(t.approved.length, 0);
  assert.deepEqual(splitStaffMessage("ลูกค้า สยาม วู่จิน จำกัด").commands.map((c) => c.text), ["ลูกค้า สยาม วู่จิน จำกัด"]);
  assert.deepEqual(splitStaffMessage("ลูกค้า ดุสิต วู่จิน อนุมัติ").commands.map((c) => c.text), ["ลูกค้า ดุสิต", "วู่จิน", "อนุมัติ"]);
});

test('"วู่จิน" หลังบอทเตือน -> เลือกแล้วอนุมัติต่อ (คำสั่งเดิมในข้อความไม่หาย)', async () => {
  for (const [first, subtotal] of [["อนุมัติ", 142500], ["ส่วนลด ทั้งหมด=10% อนุมัติ", 128250]] as const) {
    for (const reply of ["วู่จิน", "วู่จิน อนุมัติ", "บริษัท วู่จิน"]) {
      const t = setup();
      await t.say(`${THREE}\nดุสิต`);
      assert.match(await t.say(first), /ยังไม่ได้เลือกบริษัท/);
      assert.match(await t.say(reply), /เปิดใบเสนอราคา/, reply);
      assert.equal(t.approved[0].subtotal, subtotal);
    }
  }
  // Order + approve in one message, no draft yet.
  const one = setup();
  assert.match(await one.say(`${THREE}\nดุสิต\nอนุมัติ`), /ยังไม่ได้เลือกบริษัท/);
  assert.match(await one.say("เครื่องเย็น"), /เปิดใบเสนอราคา/);
  assert.equal(one.approved[0].items.length, 3);

  // Any other message in between: the choice only selects.
  const t = setup();
  await t.say(`${THREE}\nดุสิต`);
  await t.say("อนุมัติ");
  assert.equal(await t.raw("ส่งต่างจังหวัดไหม"), null);
  assert.match(await t.say("วู่จิน"), /บริษัทผู้ออกใบ: วู่จิน/);
  assert.equal(t.approved.length, 0);
});

test('"วู่จิน" ตอนไม่มีร่าง -> ตอบ FAQ', async () => {
  const t = setup();
  assert.equal(await t.raw("วู่จิน"), null);
  assert.equal(await t.raw("เครื่องเย็นค่ะ"), null);
  assert.equal(t.drafts.size, 0);
});

test("ลูกค้าใหม่ไม่มีเบอร์: พร้อมที่อยู่ / ตอบ ไม่มี / ในข้อความแรก / เพิ่มเบอร์ภายหลัง", async () => {
  const addr = "99 ถ.ทดสอบ กรุงเทพฯ";
  const t = setup([]);
  await t.say("L 1/2 10 เส้น\nบจก. ไร้สาย");
  assert.match(await t.say(`${addr} ไม่มีเบอร์`), /ที่อยู่: 99 ถ\.ทดสอบ กรุงเทพฯ\nโทร: -/);
  assert.deepEqual([t.book["ไร้สาย"].address, t.book["ไร้สาย"].phone], [addr, ""]);
  assert.match(await t.say("แก้ลูกค้า เบอร์ 02-999-8888"), /โทร: 02-999-8888/);
  assert.equal(Object.keys(t.book).length, 1);

  for (const none of ["ไม่มี", "ไม่มีเบอร์", "-", "ไม่มีค่ะ"]) {
    const a = setup([]);
    await a.say("L 1/2 10 เส้น\nบจก. ไร้สาย");
    assert.match(await a.say(addr), /รบกวนแจ้งเบอร์โทรค่ะ \(ถ้าไม่มี พิมพ์ ไม่มี\)$/);
    assert.match(await a.say(none), /📝[\s\S]*โทร: -/, none);
    assert.equal(a.book["ไร้สาย"].phone, "");
  }
  const b = setup([]);
  assert.match(await b.say(`L 1/2 10 เส้น\nบจก. ไร้สาย\n${addr}\nไม่มีเบอร์`), /📝[\s\S]*โทร: -/);
  const c = setup([]);
  await c.say("L 1/2 10 เส้น\nบจก. ไร้สาย");
  assert.match(await c.say("ไม่มีเบอร์"), /รบกวนแจ้งที่อยู่$/); // the address is still required
  assert.match(await c.say(addr), /โทร: -/);
});

test("เลือกบริษัทผู้ออกใบอัตโนมัติตามสมุดลูกค้า / พนักงานเลือกเองชนะเสมอ / จำบริษัทที่ใช้ล่าสุด", async () => {
  const withIssuer = { ...DUSIT, issuer: "kreungyen" } as Customer;
  const t = setup([withIssuer]);
  assert.match(await t.say(`${THREE}\nดุสิต`), /บริษัทผู้ออกใบ: เครื่องเย็น \(ตามสมุดลูกค้า\)/);
  await t.say("แก้ลูกค้า");
  assert.match(await t.say("เบอร์ 02-999-8888"), /บริษัทผู้ออกใบ: เครื่องเย็น \(ตามสมุดลูกค้า\)/); // edit keeps it
  assert.match(await t.say("อนุมัติ"), /เปิดใบเสนอราคา/);
  assert.equal(t.approved[0].issuer, "kreungyen");
  assert.equal(t.book[bookKey(DUSIT)].issuer, "kreungyen");

  // Typed by staff, before or after the customer in the same message: staff wins and the book learns it.
  for (const text of [`วู่จิน\n${THREE}\nดุสิต\nอนุมัติ`, `${THREE}\nดุสิต\nวู่จิน\nอนุมัติ`]) {
    const s = setup([withIssuer]);
    assert.match(await s.say(text), /เปิดใบเสนอราคา/, text);
    assert.equal(s.approved[0].issuer, "wujin", text);
    assert.equal(s.book[bookKey(DUSIT)].issuer, "wujin", text);
    assert.match(await s.say(`${THREE}\nดุสิต`), /บริษัทผู้ออกใบ: วู่จิน \(ตามสมุดลูกค้า\)/, text);
  }

  // A customer without an issuer in the book: still asked; switching customers drops the book's issuer.
  const n = setup([withIssuer, cust("บจก. เอสเคแอร์")]);
  await n.say(`${THREE}\nดุสิต`);
  assert.match(await n.say("ลูกค้า เอสเคแอร์"), /บริษัทผู้ออกใบ: ยังไม่เลือก/);
  assert.match(await n.say("อนุมัติ"), /^ยังไม่ได้เลือกบริษัทผู้ออกใบ/);
  assert.match(await n.say("เครื่องเย็น"), /เปิดใบเสนอราคา/);
  assert.equal(n.book[bookKey(cust("บจก. เอสเคแอร์"))].issuer, "kreungyen");
});
