import { test } from "node:test";
import assert from "node:assert/strict";
import {
  handleGroupText,
  quoteYYMM,
  sendDraftToAdminGroup,
  splitCommands,
  type AdminDeps,
  type AdminStore,
  type ApprovedQuote,
  type PushMessage,
} from "../lib/admin.ts";
import type { QuoteRequest } from "../lib/checkout.ts";

const ADMIN = "Cadmin-group";
const OTHER = "Cother-group";
const CODE = "s3cret-42";
const NOW = new Date("2026-11-28T05:00:00Z"); // 28 พ.ย. 2569 (Bangkok)

function makeRequest(n: number): QuoteRequest {
  return {
    requestId: `QR-20261128-REQ${n}`,
    status: "pending",
    userId: `Ucustomer${n}`,
    customer: { companyName: "บริษัท ทดสอบ จำกัด", branch: "สำนักงานใหญ่", address: "1 ถ.สุขุมวิท กรุงเทพฯ 10110", phone: "02-111-2222" },
    items: [
      { code: "ST-013", name: "ท่อทองแดง L 1/2 x 0.89mm x 6m", unit: "เส้น", quantity: 10, unitPrice: 1130 },
      { code: "ST-024", name: "ท่อทองแดง M 1/2 x 0.51mm x 6m", unit: "เส้น", quantity: 20, unitPrice: 645 },
      { code: "AF-3438", name: "AEROFLEX:ฉนวนยางท่อ 3438 (หนา 3/4 ท่อ 3/8 ยาว 1.83ม.)", unit: "เส้น", quantity: 100, unitPrice: 120 },
    ],
    subtotal: 0,
    vat: 0,
    total: 0,
    createdAt: NOW.toISOString(),
  };
}

/** In-memory version of the Redis store. */
function memoryStore(initial: QuoteRequest[] = []) {
  let group: string | null = null;
  let shortSeq = 0;
  const requests = new Map<string, QuoteRequest>();
  const pending: string[] = [];
  const seqs = new Map<string, number>();
  const approved: ApprovedQuote[] = [];
  for (const r of initial) {
    requests.set(r.requestId, r);
    pending.push(r.requestId);
  }
  const store: AdminStore = {
    getAdminGroup: async () => group,
    setAdminGroup: async (id) => void (group = id),
    listPending: async () => pending.map((id) => requests.get(id)!),
    getByShortId: async (n) => [...requests.values()].find((r) => r.shortId === n) ?? null,
    ensureShortId: async (r) => {
      if (r.shortId) return r;
      const next = { ...r, shortId: ++shortSeq };
      requests.set(r.requestId, next);
      return next;
    },
    saveRequest: async (r) => void requests.set(r.requestId, r),
    removePending: async (id) => void pending.splice(pending.indexOf(id), 1),
    nextQuoteSeq: async (yymm) => {
      seqs.set(yymm, (seqs.get(yymm) ?? 0) + 1);
      return seqs.get(yymm)!;
    },
    saveApproved: async (q) => void approved.push(q),
    getApproved: async (no) => approved.find((q) => q.quoteNo === no) ?? null,
  };
  return { store, requests, pending, approved, group: () => group };
}

function setup(initial: QuoteRequest[] = [], opts: { setupCode?: string; pdfFails?: boolean; pushFails?: boolean } = { setupCode: CODE }) {
  const { setupCode } = opts;
  const mem = memoryStore(initial);
  const pushes: { to: string; messages: PushMessage[] }[] = [];
  let links = 0;
  const link = async () => (opts.pdfFails ? null : `https://bot.test/api/quote/t${++links}`);
  const deps: AdminDeps = {
    store: mem.store,
    push: async (to, messages) => {
      pushes.push({ to, messages });
      return !(opts.pushFails && to.startsWith("U"));
    },
    createPdf: link,
    getPdfLink: link,
    setupCode,
    now: () => NOW,
  };
  const say = (text: string, groupId = ADMIN) => handleGroupText(text, groupId, deps);
  return { mem, pushes, deps, say, opts };
}

const customerPushes = (pushes: { to: string }[]) => pushes.filter((p) => p.to.startsWith("U"));

test("ตั้งกลุ่ม: รหัสผิด / ไม่มี env -> เงียบ, รหัสถูก -> ตั้งและส่งคำขอที่ค้างเข้ากลุ่ม", async () => {
  const noEnv = setup([], {}); // ADMIN_SETUP_CODE not set
  assert.deepEqual(await noEnv.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`), { handled: true, messages: [] });
  assert.equal(noEnv.mem.group(), null);

  const t = setup([makeRequest(1), makeRequest(2)]);
  assert.deepEqual(await t.say("ตั้งเป็นกลุ่มแอดมิน wrong"), { handled: true, messages: [] });
  assert.equal(t.mem.group(), null);
  assert.equal(t.pushes.length, 0);

  assert.deepEqual(await t.say(`ตั้งเป็นกลุ่มแอดมิน${CODE}`), { handled: true, messages: ["ตั้งเป็นกลุ่มแอดมินเรียบร้อยค่ะ"] });
  assert.equal(t.mem.group(), ADMIN);
  assert.deepEqual(
    t.pushes.map((p) => p.to),
    [ADMIN, ADMIN],
  );
  const first = t.pushes[0].messages.join("\n");
  assert.match(first, /^📋 คำขอใบเสนอราคา #1\nลูกค้า: บริษัท ทดสอบ จำกัด \(สำนักงานใหญ่\)/);
  assert.match(first, /โทร: 02-111-2222/);
  assert.match(first, /1\. ท่อทองแดง L 1\/2 x 0\.89mm x 6m\n   10 เส้น × 1,130\.00 = 11,300\.00/);
  // 11,300 + 12,900 + 12,000 = 36,200 ; VAT 2,534 ; 38,734
  assert.match(first, /รวมเป็นเงิน 36,200\.00 บาท\nVAT 7% 2,534\.00 บาท\nรวมทั้งสิ้น 38,734\.00 บาท/);
  assert.match(first, /คำสั่ง: ส่วนลด #1/);
  assert.match(String(t.pushes[1].messages[0]), /#2/);

  // Setting it again from another group replaces the old one.
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`, OTHER);
  assert.equal(t.mem.group(), OTHER);
});

test("ในกลุ่มแอดมิน ข้อความอื่นเงียบ, กลุ่มอื่นไม่ใช่ของแอดมิน, คำสั่งผิดรูปแบบตอบตัวอย่าง", async () => {
  const t = setup([makeRequest(1)]);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  assert.deepEqual(await t.say("สวัสดีค่ะ"), { handled: true, messages: [] });
  assert.deepEqual(await t.say("น้องแอดมิน ราคาท่อ"), { handled: true, messages: [] });
  assert.deepEqual(await t.say("สวัสดีค่ะ\nราคา วันนี้ขึ้นไหม"), { handled: true, messages: [] });
  assert.deepEqual(await t.say("ดู #1", OTHER), { handled: false, messages: [] });
  assert.match((await t.say("ส่วนลด #1 abc")).messages[0], /ตัวอย่าง: ส่วนลด #1 1-2=23% 3=43%/);
  assert.match((await t.say("ส่วนลด #1 5=10%")).messages[0], /ตัวอย่าง/); // only 3 lines
  assert.match((await t.say("อนุมัติ")).messages[0], /^คำสั่งกลุ่มแอดมิน:/);
  assert.deepEqual((await t.say("ดู #99")).messages, ["ไม่พบคำขอ #99 ค่ะ"]);
  assert.equal(
    (await t.say("รายการรอ")).messages[0],
    "คำขอที่รออนุมัติ 1 รายการ\n#1 บริษัท ทดสอบ จำกัด (สำนักงานใหญ่) · 3 รายการ · 38,734.00 บาท · ยังไม่เลือกบริษัท",
  );
  assert.match((await t.say("ดู#๑")).messages[0], /^📋 คำขอใบเสนอราคา #1/);
});

test("ส่วนลดหลายช่วง + ทั้งหมด (เลขไทย/ไม่มีเว้นวรรค)", async () => {
  const t = setup([makeRequest(1)]);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);

  const draft = (await t.say("ส่วนลด #1 1-2=23% 3=43%")).messages.join("\n");
  // 10 × 1130 × 0.77 = 8,701.00 ; 20 × 645 × 0.77 = 9,933.00 ; 100 × 120 × 0.57 = 6,840.00
  assert.match(draft, /10 เส้น × 1,130\.00 ลด 23% = 8,701\.00/);
  assert.match(draft, /20 เส้น × 645\.00 ลด 23% = 9,933\.00/);
  assert.match(draft, /100 เส้น × 120\.00 ลด 43% = 6,840\.00/);
  assert.match(draft, /รวมเป็นเงิน 25,474\.00 บาท\nVAT 7% 1,783\.18 บาท\nรวมทั้งสิ้น 27,257\.18 บาท/);
  const saved = t.mem.requests.get("QR-20261128-REQ1")!;
  assert.deepEqual(
    saved.items.map((i) => i.discountPercent),
    [23, 23, 43],
  );
  assert.equal(saved.total, 27257.18);

  const all = (await t.say("ส่วนลด#๑ ทั้งหมด=๒๐%")).messages.join("\n");
  assert.match(all, /รวมเป็นเงิน 28,960\.00 บาท/); // 36,200 × 0.8
  assert.deepEqual(
    t.mem.requests.get("QR-20261128-REQ1")!.items.map((i) => i.discountPercent),
    [20, 20, 20],
  );
});

test("แก้ราคาต่อหน่วย", async () => {
  const t = setup([makeRequest(1)]);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  const draft = (await t.say("ราคา #1 3=1,200")).messages.join("\n");
  assert.match(draft, /100 เส้น × 1,200\.00 \(เดิม 120\.00\) = 120,000\.00/);
  const item = t.mem.requests.get("QR-20261128-REQ1")!.items[2];
  assert.equal(item.unitPrice, 1200);
  assert.equal(item.listPrice, 120);
  assert.match((await t.say("ราคา #1 3=10%")).messages[0], /ตัวอย่าง: ราคา #1 3=1200/);
});

test("อนุมัติโดยยังไม่เลือกบริษัท -> เตือน ยังไม่ออกเลข", async () => {
  const t = setup([makeRequest(1)]);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  const r = await t.say("อนุมัติ #1");
  assert.match(r.messages[0], /ยังไม่ได้เลือกบริษัทผู้ออกใบ/);
  assert.equal(t.mem.requests.get("QR-20261128-REQ1")!.status, "pending");
  assert.equal(t.mem.approved.length, 0);
  assert.equal(customerPushes(t.pushes).length, 0);
});

test("อนุมัติครบ -> BQ6911-0001 แจ้งลูกค้า, ใบต่อไป BQ6911-0002 (นับร่วมกันทั้ง 2 บริษัท)", async () => {
  assert.equal(quoteYYMM(NOW), "6911");
  const t = setup([makeRequest(1), makeRequest(2)]);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);

  await t.say("ส่วนลด #1 ทั้งหมด=10%");
  assert.match((await t.say("บริษัท #1 วู่จิน")).messages.join("\n"), /บริษัทผู้ออกใบ: วู่จิน/);
  await t.say("อ้างอิง #1 PO-7788");
  assert.deepEqual((await t.say("อนุมัติ #1")).messages, ["อนุมัติ BQ6911-0001 แล้วค่ะ\nhttps://bot.test/api/quote/t1"]);

  const q = t.mem.approved[0];
  assert.equal(q.quoteNo, "BQ6911-0001");
  assert.equal(q.issuer, "wujin");
  assert.deepEqual(q.issuerCompany, {
    name: "บริษัท ไทยแน่ วู่จิน จำกัด",
    address: "224/50-52 ถนนหลานหลวง แขวงคลองมหานาค เขตป้อมปราบศัตรูพ่าย กรุงเทพฯ 10100",
    phone: "T:(092)514-1030 (02)-121-4505",
  });
  assert.equal(q.reference, "PO-7788");
  assert.equal(q.validityDays, 3);
  assert.equal(q.payment, "เงินสด");
  assert.equal(q.quoteDate, "2026-11-28");
  assert.equal(q.subtotal, 32580); // 36,200 × 0.9
  assert.equal(q.vat, 2280.6);
  assert.equal(q.total, 34860.6);
  assert.deepEqual(
    q.items.map((i) => i.lineTotal),
    [10170, 11610, 10800],
  );
  assert.equal(t.mem.requests.get("QR-20261128-REQ1")!.status, "approved");
  assert.deepEqual(t.mem.pending, ["QR-20261128-REQ2"]);

  const [card] = t.pushes.find((p) => p.to === "Ucustomer1")!.messages;
  assert.ok(typeof card !== "string" && card.type === "flex");
  const json = JSON.stringify(card);
  assert.match(json, /BQ6911-0001/);
  assert.match(json, /34,860\.60 บาท/);
  assert.match(json, /"label":"เปิดใบเสนอราคา","uri":"https:\/\/bot\.test\/api\/quote\/t1"/);

  assert.match((await t.say("อนุมัติ #1")).messages[0], /อนุมัติแล้ว \(BQ6911-0001\)/);

  await t.say("บริษัท #2 เครื่องเย็น");
  assert.deepEqual((await t.say("อนุมัติ #2")).messages, ["อนุมัติ BQ6911-0002 แล้วค่ะ\nhttps://bot.test/api/quote/t2"]);
  assert.equal(t.mem.approved[1].issuer, "kreungyen");
});

test("ยกเลิก -> rejected ออกจากคิว ไม่แจ้งลูกค้า", async () => {
  const t = setup([makeRequest(1)]);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  assert.deepEqual((await t.say("ยกเลิก #1")).messages, ["ยกเลิกคำขอ #1 แล้วค่ะ"]);
  assert.equal(t.mem.requests.get("QR-20261128-REQ1")!.status, "rejected");
  assert.deepEqual(t.mem.pending, []);
  assert.equal(customerPushes(t.pushes).length, 0);
  assert.deepEqual((await t.say("รายการรอ")).messages, ["ไม่มีคำขอที่รออนุมัติค่ะ"]);
});

test("คำขอใหม่: ส่งร่างเข้ากลุ่มเมื่อมีกลุ่ม, ไม่มีกลุ่ม = เก็บในคิวเฉย ๆ", async () => {
  const t = setup();
  const req = await t.mem.store.ensureShortId(makeRequest(5));
  assert.equal(await sendDraftToAdminGroup(req, t.deps), false);
  assert.equal(t.pushes.length, 0);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  assert.equal(await sendDraftToAdminGroup(req, t.deps), true);
  assert.equal(t.pushes.at(-1)!.to, ADMIN);
  assert.match(String(t.pushes.at(-1)!.messages[0]), /#1/);
});

test("PDF ไม่สำเร็จ -> ยังอนุมัติ แจ้งแอดมิน ไม่ส่งลูกค้า แล้วใช้ pdf / ส่งลูกค้า ได้", async () => {
  const t = setup([makeRequest(1)], { setupCode: CODE, pdfFails: true });
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  await t.say("บริษัท #1 วู่จิน");
  const r = (await t.say("อนุมัติ #1")).messages[0];
  assert.match(r, /^อนุมัติ BQ6911-0001 แล้วค่ะ\n.*สร้าง PDF ไม่สำเร็จ.*pdf BQ6911-0001/);
  assert.equal(t.mem.requests.get("QR-20261128-REQ1")!.status, "approved");
  assert.equal(customerPushes(t.pushes).length, 0);
  assert.match((await t.say("pdf BQ6911-0001")).messages[0], /ไม่สำเร็จ/);

  t.opts.pdfFails = false;
  assert.match((await t.say("PDF bq๖๙๑๑-๐๐๐๑")).messages[0], /^สร้าง PDF BQ6911-0001 แล้วค่ะ\nhttps:/);
  assert.equal(customerPushes(t.pushes).length, 0);
  assert.equal((await t.say("ส่งลูกค้าBQ6911-0001")).messages[0], "ส่งใบเสนอราคา BQ6911-0001 ให้ลูกค้าแล้วค่ะ");
  assert.equal(customerPushes(t.pushes).length, 1);

  t.opts.pushFails = true;
  assert.match((await t.say("ส่งลูกค้า BQ6911-0001")).messages[0], /ให้ลูกค้าไม่สำเร็จ/);
  assert.match((await t.say("pdf BQ6911-9999")).messages[0], /^ไม่พบใบเสนอราคา/);
  assert.match((await t.say("pdf")).messages[0], /ตัวอย่าง: pdf BQ6911-0001/);
  assert.deepEqual(await t.say("pdf BQ6911-0001", OTHER), { handled: false, messages: [] });
});

test("แยกหลายคำสั่งในข้อความเดียว", () => {
  const split = (t: string) => splitCommands(t)?.commands;
  const three = ["ส่วนลด #2 ทั้งหมด=48%", "บริษัท #2 เครื่องเย็น", "อนุมัติ #2"];
  assert.deepEqual(split(three.join(" ")), three);
  assert.deepEqual(split(three.join("\n\n")), three);
  assert.deepEqual(split("ส่วนลด 2 ทั้งหมด=48%บริษัท 2 เครื่องเย็นอนุมัติ 2"), ["ส่วนลด 2 ทั้งหมด=48%", "บริษัท 2 เครื่องเย็น", "อนุมัติ 2"]);
  assert.deepEqual(split("ส่วนลด #2 1=23%\n3=43%"), ["ส่วนลด #2 1=23%\n3=43%"]); // continuation line
  assert.deepEqual(split("อ้างอิง #2 โครงการ ราคา 5 ดาว บริษัท 3 แห่ง อนุมัติ #2"), ["อ้างอิง #2 โครงการ ราคา 5 ดาว บริษัท 3 แห่ง", "อนุมัติ #2"]);
  assert.deepEqual(split("บริษัท #2 บริษัท ไทยแน่ วู่จิน จำกัด"), ["บริษัท #2 บริษัท ไทยแน่ วู่จิน จำกัด"]);
  assert.deepEqual(split("อนุมัติ #2 pdf BQ6911-0001"), ["อนุมัติ #2", "pdf BQ6911-0001"]);
  assert.equal(split("สวัสดีค่ะ อนุมัติ #2"), undefined);
});

async function adminReady(n = 1, opts?: { setupCode?: string; pdfFails?: boolean }) {
  const t = setup(Array.from({ length: n }, (_, i) => makeRequest(i + 1)), opts);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  const req = (i = 1) => t.mem.requests.get(`QR-20261128-REQ${i}`)!;
  return { ...t, req };
}

test("หลายคำสั่ง: แก้แล้วอนุมัติในข้อความเดียว (บรรทัดเดียว / หลายบรรทัด / อนุมัติมาก่อน) ตอบข้อความเดียว", async () => {
  for (const text of [
    "ส่วนลด #1 ทั้งหมด=48% บริษัท #1 เครื่องเย็น อนุมัติ #1",
    "ส่วนลด #1 ทั้งหมด=48%\nบริษัท #1 เครื่องเย็น\nอนุมัติ #1",
    "อนุมัติ #1 บริษัท #๑ เครื่องเย็น ส่วนลด#๑ ทั้งหมด=๔๘%",
  ]) {
    const t = await adminReady();
    assert.deepEqual((await t.say(text)).messages, ["อนุมัติ BQ6911-0001 แล้วค่ะ\nhttps://bot.test/api/quote/t1"]);
    assert.equal(t.mem.approved[0].issuer, "kreungyen");
    assert.equal(t.mem.approved[0].subtotal, 18824); // 36,200 × 0.52
    assert.equal(customerPushes(t.pushes).length, 1);
  }
});

test("หลายคำสั่งโดยไม่อนุมัติ -> ร่างล่าสุดข้อความเดียว", async () => {
  const t = await adminReady();
  const { messages } = await t.say("ราคา #1 3=200 ส่วนลด #1 1-2=23% 3=43% อ้างอิง #1 PO-9 บริษัท #1 วู่จิน");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].match(/📋/g)!.length, 1);
  assert.match(messages[0], /บริษัทผู้ออกใบ: วู่จิน\nอ้างอิง: PO-9/);
  assert.match(messages[0], /100 เส้น × 200\.00 \(เดิม 120\.00\) ลด 43% = 11,400\.00/);
  assert.equal(t.req().reference, "PO-9");
  assert.equal(t.req().status, "pending");
});

test("หลายคำสั่ง: มีคำสั่งผิด -> หยุด ไม่บันทึก ไม่อนุมัติ และบอกคำสั่งที่ผิด", async () => {
  const cases: [string, RegExp][] = [
    ["บริษัท #1 วู่จิน ส่วนลด #1 9=10% อนุมัติ #1", /ผิดที่คำสั่ง "ส่วนลด #1 9=10%"/],
    ["อนุมัติ #1 บริษัท #1 วู่จิน ราคา #1 abc", /ผิดที่คำสั่ง "ราคา #1 abc"/],
    ["ส่วนลด #1 ทั้งหมด=10% อนุมัติ #1", /ผิดที่คำสั่ง "อนุมัติ #1"[\s\S]*ยังไม่ได้เลือกบริษัท/],
    ["บริษัท #1 วู่จิน อนุมัติ #99", /ผิดที่คำสั่ง "อนุมัติ #99"[\s\S]*ไม่พบคำขอ #99/],
    ["บริษัท #1 วู่จิน อนุมัติ", /ผิดที่คำสั่ง "อนุมัติ"/],
    ["บริษัท #1 วู่จิน ส่วนลดด #1 1=10% อนุมัติ #1", /ผิดที่คำสั่ง "บริษัท #1 วู่จิน ส่วนลดด #1 1=10%"/],
    ["บริษัท #1 วู่จิน\nลด #1 10%\nอนุมัติ #1", /ผิดที่คำสั่ง "บริษัท #1 วู่จิน ลด #1 10%"/],
    ["อ้างอิง #1 PO-1\nลด #1 10%\nบริษัท #1 วู่จิน อนุมัติ #1", /ผิดที่คำสั่ง "อ้างอิง #1/],
    ["ลด #1 10%\nบริษัท #1 วู่จิน\nอนุมัติ #1", /ผิดที่คำสั่ง "ลด #1 10%"/],
    ["บริษัท #1 วู่จิน อนุมัติ #1 ยกเลิก #1", /ผิดที่คำสั่ง "ยกเลิก #1"[\s\S]*ซ้ำ/],
    ["บริษัท #1 วู่จิน อนุมัติ #1 อนุมัติ #2", /ผิดที่คำสั่ง "อนุมัติ #2"/],
  ];
  for (const [text, expected] of cases) {
    const t = await adminReady(2);
    const { messages } = await t.say(text);
    assert.equal(messages.length, 1, text);
    assert.match(messages[0], expected);
    assert.match(messages[0], /ยังไม่ได้ทำคำสั่งใดในข้อความนี้/);
    assert.equal(t.mem.approved.length, 0, text);
    assert.equal(t.req().status, "pending");
    assert.equal(t.req().issuer, undefined);
    assert.equal(t.req().items[0].discountPercent, undefined);
    assert.equal(customerPushes(t.pushes).length, 0);
  }
  // A single approval with leftover text is not approved either.
  const t = await adminReady();
  await t.say("บริษัท #1 วู่จิน");
  assert.match((await t.say("อนุมัติ #1 ลด 10%")).messages[0], /ตัวอย่าง: อนุมัติ #1/);
  assert.equal(t.mem.approved.length, 0);
  assert.match((await t.say("อนุมัติ #1 ค่ะ")).messages[0], /^อนุมัติ BQ6911-0001/);
});

test('"เครื่องเย็น #1" ใช้แทน "บริษัท #1 เครื่องเย็น" และรวมกับคำสั่งอื่นได้', async () => {
  const t = await adminReady(2);
  assert.match((await t.say("เครื่องเย็น #1")).messages[0], /บริษัทผู้ออกใบ: เครื่องเย็น/);
  assert.match((await t.say("วู่จิน#๑")).messages[0], /บริษัทผู้ออกใบ: วู่จิน/);
  assert.match((await t.say("ส่วนลด #2 ทั้งหมด=10% เครื่องเย็น #2 อนุมัติ #2")).messages[0], /^อนุมัติ BQ6911-0001/);
  assert.equal(t.mem.approved[0].issuer, "kreungyen");
  assert.deepEqual(await t.say("วู่จิน"), { handled: true, messages: [] }); // no #: ordinary chat
});

test("ร่างในกลุ่มแอดมิน: ลูกค้าไม่มีเบอร์ แสดง โทร: -", async () => {
  const req = makeRequest(1);
  req.customer = { ...req.customer, phone: "" };
  const t = setup([req]);
  await t.say(`ตั้งเป็นกลุ่มแอดมิน ${CODE}`);
  assert.match(String(t.pushes[0].messages[0]), /\nโทร: -\n/);
});
