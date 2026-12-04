// Runs the real lib/chat.ts against fake Redis / Gemini / LINE / Blob to compare staff with customers.
import * as nodeModule from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PushMessage } from "../lib/admin.ts";

// Newer than @types/node 20.
const { registerHooks } = nodeModule as any;
registerHooks({
  resolve(spec: string, ctx: unknown, next: (s: string, c: unknown) => unknown) {
    if (spec.startsWith(".") && !/\.\w+$/.test(spec)) {
      try {
        return next(`${spec}.ts`, ctx);
      } catch {}
    }
    return next(spec, ctx);
  },
});

Object.assign(process.env, {
  KV_REST_API_URL: "https://fake-redis.test",
  KV_REST_API_TOKEN: "t",
  PRODUCTS_CSV_URL: "https://sheet.test/products",
  SHEET_CSV_URL: "https://sheet.test/faq",
  GEMINI_API_KEY: "k",
  ADMIN_SETUP_CODE: "abc123",
  LINE_CHANNEL_ACCESS_TOKEN: "t",
});
delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
delete process.env.VERCEL_URL;
delete process.env.PUBLIC_BASE_URL; // the PDF step fails before any upload

type Json = any;
const db = new Map<string, Json>();
const pushes: { to: string; text: string }[] = [];
let gemini: Json = { action: "answer", reply: "สวัสดีค่ะ" };
let redisDown = "";

function cmd([name, ...a]: Json[]): Json {
  const c = String(name).toUpperCase();
  if (c === redisDown) throw new Error("down");
  const hash = () => (db.get(a[0]) ?? {}) as Record<string, string>;
  switch (c) {
    case "GET": return db.get(a[0]) ?? null;
    case "MGET": return a.map((k) => db.get(k) ?? null);
    case "SET": db.set(a[0], a[1]); return "OK";
    case "DEL": return db.delete(a[0]) ? 1 : 0;
    case "EXPIRE": return 1;
    case "INCR": db.set(a[0], String(Number(db.get(a[0]) ?? 0) + 1)); return Number(db.get(a[0]));
    case "LPUSH": db.set(a[0], [...a.slice(1), ...(db.get(a[0]) ?? [])]); return 1;
    case "RPUSH": db.set(a[0], [...(db.get(a[0]) ?? []), ...a.slice(1)]); return 1;
    case "LTRIM": return "OK";
    case "LRANGE": return db.get(a[0]) ?? [];
    case "SISMEMBER": return (db.get(a[0]) ?? new Set()).has(a[1]) ? 1 : 0;
    case "SADD": db.set(a[0], (db.get(a[0]) ?? new Set()).add(a[1])); return 1;
    case "SREM": return (db.get(a[0]) ?? new Set()).delete(a[1]) ? 1 : 0;
    case "HSET": db.set(a[0], { ...hash(), [a[1]]: a[2] }); return 1;
    case "HGETALL": return Object.entries(hash()).flat();
  }
  throw new Error(`unexpected ${c}`);
}

globalThis.fetch = (async (url: Json, init: Json) => {
  const u = String(url?.url ?? url);
  const json = (o: Json, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.startsWith("https://fake-redis.test")) {
    const body = JSON.parse(init.body);
    try {
      return json(Array.isArray(body[0]) ? body.map((c: Json) => ({ result: cmd(c) })) : { result: cmd(body) });
    } catch (e) {
      return json({ error: String(e) }, 400);
    }
  }
  if (u.includes("api.line.me")) {
    const b = JSON.parse(init.body);
    pushes.push({ to: b.to, text: JSON.stringify(b.messages) });
    return json({});
  }
  if (u.includes("sheet.test/products")) {
    return new Response('รหัสสินค้า,ชื่อสินค้า,หน่วย,ราคาต่อหน่วย\nST-013,ท่อทองแดง L 1/2 x 0.89mm x 6m,เส้น,"1,130.00"\nST-014,ท่อทองแดง L 5/8 x 1.02mm x 6m,เส้น,"1,620.00"');
  }
  if (u.includes("sheet.test/faq")) return new Response("หมวด,คำถาม,คำตอบ\nส่ง,จัดส่ง,ส่งทั่วประเทศค่ะ");
  if (u.includes("generativelanguage")) {
    const customer = String(JSON.parse(init.body).contents[0].parts[0].text).includes("<message>");
    const out = customer
      ? { isCustomerInfo: true, companyName: "บริษัท ทดสอบ จำกัด", branch: "สำนักงานใหญ่", address: "1 ถ.สุขุมวิท 10110", phone: "02-111-2222" }
      : gemini;
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] }, finishReason: "STOP" }], usageMetadata: {} });
  }
  throw new Error(`unexpected fetch ${u}`);
}) as Json;

const logs: string[] = [];
console.log = (...a: unknown[]) => void logs.push(JSON.stringify(a));
console.error = (...a: unknown[]) => void logs.push(JSON.stringify(a));

const { handleChat } = await import("../lib/chat.ts");
async function say(user: string, text: string): Promise<string> {
  const r = await handleChat(user, text);
  await r.save();
  return r.messages.map((m: PushMessage) => (typeof m === "string" ? m : JSON.stringify(m))).join("\n");
}

test("ผู้ใช้ทั่วไป: ทำงานแบบเดิม (ตะกร้า -> ข้อมูลบริษัท -> คำขอเข้ากลุ่มแอดมิน)", async () => {
  db.set("admin:groupId", "Cadmin");
  gemini = { action: "add", items: [{ query: "L 1/2", quantity: 10 }] };
  assert.match(await say("Ucust", "L 1/2 10 เส้น\nบจก. ดุสิต"), /^สรุปรายการเบื้องต้นค่ะ/);
  assert.match(await say("Ucust", "ขอใบเสนอราคา"), /รบกวนแจ้งข้อมูลสำหรับออกใบเสนอราคา/);
  assert.match(await say("Ucust", "บริษัท ทดสอบ จำกัด สำนักงานใหญ่ ..."), /ยืนยัน/);
  assert.match(await say("Ucust", "ยืนยัน"), /รับคำขอใบเสนอราคาเรียบร้อย/);
  assert.equal(pushes.at(-1)!.to, "Cadmin");
  assert.match(pushes.at(-1)!.text, /คำขอใบเสนอราคา #1/);
  gemini = { action: "answer", reply: "คำตอบทั่วไป" };
  for (const t of ["อนุมัติ", "รายชื่อลูกค้า", "ยกเลิกพนักงาน", "บริษัท วู่จิน"]) assert.equal(await say("Ucust", t), "คำตอบทั่วไป", t);
  assert.equal(db.has("customerbook"), false);
  assert.ok(![...db.keys()].some((k) => k.startsWith("staff:draft")));
});

test("พนักงาน: ลงทะเบียน -> ร่าง -> ถามทั่วไป -> อนุมัติ โดยไม่ส่งเข้ากลุ่มแอดมิน และไม่ log ข้อมูล", async () => {
  const pushed = pushes.length;
  assert.equal(await say("Ustaff", "ลงทะเบียนพนักงาน nope"), "รหัสไม่ถูกต้องค่ะ");
  assert.equal(await say("Ustaff", "ลงทะเบียนพนักงาน abc123"), "ลงทะเบียนพนักงานเรียบร้อยค่ะ");
  assert.equal(db.has("chat:history:Ustaff"), false); // the code is not kept in history
  const draft = await say("Ustaff", "L 1/2\nL 5/8\nอย่างละ 30 เส้น\nบจก. สยามคูลลิ่ง\n99/1 ถ.พระราม 2 เขตบางขุนเทียน 10150\n081-234-5678");
  assert.match(draft, /📝 ร่างใบเสนอราคา\nลูกค้า: บจก\. สยามคูลลิ่ง/);
  assert.ok(JSON.parse(db.get("customerbook")["สยามคูลลิ่ง"]).phone);

  gemini = { action: "answer", reply: "ส่งทั่วประเทศค่ะ" };
  assert.equal(await say("Ustaff", "ส่งต่างจังหวัดไหม"), "ส่งทั่วประเทศค่ะ");
  assert.ok(db.has("staff:draft:Ustaff"));

  // Gemini hands over to staff: a staff member with an open draft is told the draft is still there.
  const { DEFAULT_REPLY } = await import("../lib/constants.ts");
  gemini = { action: "answer", reply: DEFAULT_REPLY };
  const notUnderstood = await say("Ustaff", "อันนั้นแหละ");
  assert.match(notUnderstood, /^ยังไม่เข้าใจข้อความนี้ค่ะ ร่างใบเสนอราคายังอยู่[\s\S]*📝 ร่างใบเสนอราคา/);
  assert.ok(!notUnderstood.includes(DEFAULT_REPLY));
  assert.ok(!JSON.stringify(db.get("chat:history:Ustaff") ?? []).includes("อันนั้นแหละ"));

  redisDown = "DEL"; // cannot claim the draft: nothing is approved
  assert.match(await say("Ustaff", "บริษัท วู่จิน อนุมัติ"), /ระบบขัดข้อง/);
  redisDown = "";
  assert.match(await say("Ustaff", "อนุมัติ"), /^อนุมัติ BQ\d{4}-0001 แล้วค่ะ แต่สร้าง PDF ไม่สำเร็จ/);
  assert.equal(db.has("staff:draft:Ustaff"), false);
  assert.equal(pushes.length, pushed);

  const all = logs.join("\n");
  for (const secret of ["abc123", "nope", "Ustaff", "Ucust", "สยามคูลลิ่ง", "พระราม", "081-234", "02-111"]) assert.ok(!all.includes(secret), secret);
  for (const name of ["STAFF_REGISTERED", "CUSTOMER_BOOK_SAVED", "CUSTOMER_BOOK_MATCH", "STAFF_QUOTE_APPROVED"]) assert.ok(all.includes(name), name);
});
