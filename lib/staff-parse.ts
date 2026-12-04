// Reads staff messages (no AI): order lines, customer lines and draft commands.
// Imports use .ts extensions so `node --test` can load this file without a bundler.
import { looksLikeAddress, takeNoPhone, PHONE_RE, COMPANY_HINT_RE } from "./checkout.ts";
import { COMPANIES } from "./companies.ts";
import { matchProducts, tokenize, type Product } from "./match.ts";
import { QTY_UNIT_RE, SEPARATOR_RE, UNITS, cleanQuery, parseOrderText } from "./order-parse.ts";

// ---- Orders ----

/** unit: typed with the quantity ("10 เส้น"), helps tell straight pipe from coil. */
export type StaffItem = { query: string; quantity: number | null; unit?: string };
export type StaffOrder = {
  items: StaffItem[];
  /** Lines that look like products but were not understood. */
  unknown: string[];
  /** Lines that are not products: the customer's name. */
  names: string[];
  address?: string;
  phone?: string; // "" = said there is none
  /** N of "อย่างละ N". */
  each?: number;
  isOrder: boolean;
};

const QUESTION_LINE_RE =
  /(?:ไหม|มั้ย|เท่าไหร่|เท่าไร|หรือเปล่า|รึเปล่า|ยังไง|อย่างไร|อะไร(?:บ้าง)?|กี่(?:บาท|วัน|โมง|เส้น|ม้วน|เมตร))\s*(?:นะ)?(?:ค่ะ|คะ|ครับ|จ๊ะ)?\s*$|[?？]/m;
const EACH_RE = new RegExp(String.raw`(?:อย่าง|รายการ)ละ\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(?:${UNITS})?`);
const COMMAND_LIKE_RE = /[=%]|^(?:ส่วนลด|ลด|ราคา|อนุมัติ|ยกเลิก|อ้างอิง|เพิ่ม|ลบ|จำนวน|แก้|เปลี่ยน)/;

const toNumber = (s: string) => Number(s.replace(/,/g, ""));
export const cleanName = (s: string) =>
  takeNoPhone(s, false)
    .text    .replace(/^(?:ชื่อ)?ลูกค้า(?:ใหม่)?\s*[:：]?\s*/, "")
    .replace(/\s*(?:นะ)?(?:ค่ะ|คะ|ครับ)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150);

function isProductText(query: string, products: Product[]): boolean {
  const tokens = tokenize(query);
  if (tokens.some((t) => /\d/.test(t))) return matchProducts(query, products).kind !== "none";
  // No size typed: every word must be in one product's name ("กาวยาง"), so names are not mistaken for products.
  if (tokens.length === 0 || tokens.some((t) => t.length < 3)) return false;
  return products.some((p) => {
    const text = tokenize(`${p.code} ${p.name}`).join(" ");
    return tokens.every((t) => text.includes(t));
  });
}

export function parseStaffOrder(text: string, products: Product[]): StaffOrder {
  const out: StaffOrder = { items: [], unknown: [], names: [], isOrder: false };
  let waiting: StaffItem[] = []; // items without a quantity, waiting for "อย่างละ N"
  let each: number | null = null;
  let hasQuantity = false;
  let itemLines = 0;
  const { text: withoutNoPhone, noPhone } = takeNoPhone(text.replace(/^\s*[-–—_=*]+\s*$/gm, ""), true); // "---" lines are separators
  const lines = withoutNoPhone
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-•*]|\d{1,2}[.)](?=\s))\s*/, "").trim())
    .filter(Boolean);

  for (let line of lines) {
    const eachMatch = EACH_RE.exec(line);
    if (eachMatch) line = line.replace(eachMatch[0], " ").trim();

    const phone = PHONE_RE.exec(line);
    const withoutPhone = phone ? line.replace(phone[0], " ").replace(/(?:เบอร์|โทร(?:ศัพท์)?\.?|tel\.?)\s*[:：]?\s*$/i, "").trim() : line;
    const quantities = [...line.matchAll(QTY_UNIT_RE)];
    const segments = line.split(SEPARATOR_RE).map(cleanQuery).filter(Boolean);

    if (line && (COMPANY_HINT_RE.test(line) || /สาขา|สำนักงานใหญ่|^คุณ/.test(line)) && quantities.length === 0 && !looksLikeAddress(line)) {
      if (phone) out.phone = phone[0];
      out.names.push(cleanName(withoutPhone));
    } else if (quantities.length > 0) {
      itemLines++;
      hasQuantity = true;
      for (const i of parseOrderText(line)) out.items.push({ query: i.query, quantity: i.quantity ?? null, unit: i.unit });
      // Text after the last quantity is not part of any item: report it instead of dropping it.
      const last = quantities[quantities.length - 1];
      const tail = cleanQuery(line.slice(last.index + last[0].length));
      if (tail && cleanQuery(line.slice(0, quantities[0].index))) out.unknown.push(tail);
    } else if (segments.length > 0 && segments.every((s) => isProductText(s, products))) {
      itemLines++;
      for (const query of segments) {
        const item: StaffItem = { query, quantity: null };
        out.items.push(item);
        waiting.push(item);
      }
    } else if (phone && withoutPhone.replace(/[\s:：,.-]/g, "").length <= 6) {
      out.phone = phone[0];
    } else if (looksLikeAddress(line)) {
      if (phone) out.phone = phone[0];
      out.address = withoutPhone.replace(/^ที่อยู่\s*[:：]?\s*/, "").replace(/\s+/g, " ");
    } else if (line) {
      if (/\d\s*\/\s*\d|\d\s*(?:mm|มม|หุน|นิ้ว|")/.test(line) || COMMAND_LIKE_RE.test(line)) out.unknown.push(line);
      else {
        if (phone) out.phone = phone[0];
        out.names.push(cleanName(withoutPhone));
      }
    }

    if (eachMatch) {
      each = toNumber(eachMatch[1]);
      hasQuantity = true;
      for (const w of waiting) w.quantity = each;
      waiting = [];
    }
  }
  if (each !== null) for (const w of waiting) w.quantity = each;

  if (noPhone) out.phone ??= "";
  if (each !== null) out.each = each;
  out.names = out.names.filter(Boolean);
  out.isOrder =
    !QUESTION_LINE_RE.test(text) &&
    out.items.some((i) => matchProducts(i.query, products, i.unit).kind !== "none") &&
    (hasQuantity || itemLines >= 2 || out.names.length === 1);
  return out;
}

export const isQuestion = (text: string) => QUESTION_LINE_RE.test(text);

/** Answer to "how many?": "30", "30 เส้น", "อย่างละ 30" (all = every item still without a quantity). */
export function parseQuantityAnswer(text: string): { quantity: number; all: boolean } | null {
  const m = new RegExp(
    String.raw`^\s*((?:อย่าง|รายการ)ละ|จำนวน)?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(?:${UNITS})?\s*(?:นะ)?(?:ค่ะ|คะ|ครับ)?\s*$`,
  ).exec(text);
  if (!m) return null;
  const quantity = toNumber(m[2]);
  return quantity > 0 && quantity <= 1_000_000 ? { quantity, all: /ละ$/.test(m[1] ?? "") } : null;
}

// ---- Commands (no "#": they apply to the staff member's open draft) ----

export type StaffCommandName =
  | "ส่วนลด" | "ราคา" | "จำนวน" | "บริษัท" | "อ้างอิง" | "เพิ่ม" | "ลบ" | "แก้รายการ" | "แก้ลูกค้า" | "ลูกค้า" | "ลูกค้าใหม่" | "ดู" | "อนุมัติ" | "ยกเลิก" | "pdf";
/** shortIssuer: just "วู่จิน" / "เครื่องเย็น" without "บริษัท". */
export type StaffCommand = { name: StaffCommandName; args: string; text: string; shortIssuer?: true };

const ISSUER = Object.values(COMPANIES)
  .map((c) => `(?:${c.aliases.source})`)
  .join("|");
const LINES = String.raw`(?:ทั้งหมด|\d+(?:\s*-\s*\d+)?)`;
// "แก้เป็น K 1/2" / "เปลี่ยนเป็น ..." / "แก้ 2 เป็น K 3/8" / "แก้รายการที่ 2 เป็น ...": replace a line's product.
const REPLACE = String.raw`(?:แก้(?:ไข)?|เปลี่ยน)\s*(?:รายการ(?:ที่)?\s*)?(?:\d+\s*)?เป็น`;
export const REPLACE_RE = /^(?:แก้(?:ไข)?|เปลี่ยน)\s*(?:รายการ(?:ที่)?\s*)?(\d+)?\s*เป็น\s*([\s\S]*)$/;
// "ราคา 3=1200" is a command; "ราคา L 1/2 เท่าไหร่" is a question. "บริษัท วู่จิน" chooses the issuer;
// "บริษัท เครื่องเย็นสยาม จำกัด" is a customer.
const VALUE_COMMANDS = String.raw`(?:ส่วนลด\s*(?:${LINES}|=)|(?:ราคา|จำนวน)\s*${LINES}\s*=)`;
const ISSUER_COMMAND = String.raw`บริษัท\s*(?:ไทยแน่\s*)?(?:${ISSUER})(?=\s|$|จำกัด|ค่ะ|ครับ)`;
const START_RE = new RegExp(
  String.raw`^(?:${VALUE_COMMANDS}|${ISSUER_COMMAND}|อ้างอิง(?=\s|$|[:：])|เพิ่ม(?=\s|$)|ลบ\s*(?:รายการ(?:ที่)?\s*)?\d|${REPLACE}|แก้(?:ไข)?(?:ข้อมูล)?ลูกค้า|ลูกค้าใหม่(?=\s|[:：])|ลูกค้า(?=\s|[:：])|(?:ดู|อนุมัติ|ยกเลิก)(?:ค่ะ|ครับ)?(?=\s|$)|pdf\s*BQ)`,
  "i",
);
const INLINE_RE = new RegExp(
  String.raw`${VALUE_COMMANDS}|(?<=\s)(?:${ISSUER_COMMAND}|อ้างอิง(?=\s)|เพิ่ม(?=\s)|ลบ\s*(?:รายการ(?:ที่)?\s*)?\d|${REPLACE}|แก้(?:ไข)?(?:ข้อมูล)?ลูกค้า|ลูกค้าใหม่(?=\s)|ลูกค้า(?=\s)|(?:ดู|อนุมัติ|ยกเลิก)(?=\s|$))`,
  "gi",
);
// Inside "อ้างอิง <free text>" only unmistakable commands end the text.
const INLINE_AFTER_REFERENCE_RE = new RegExp(
  String.raw`(?<=\s)(?:(?:ส่วนลด|ราคา|จำนวน)\s*${LINES}\s*=|${ISSUER_COMMAND}|อนุมัติ\s*$)`,
  "gi",
);
const NEXT_COMMAND = String.raw`(?:${VALUE_COMMANDS}|${ISSUER_COMMAND}|อ้างอิง\s|เพิ่ม\s|ลบ\s*(?:รายการ(?:ที่)?\s*)?\d|${REPLACE}|แก้(?:ไข)?(?:ข้อมูล)?ลูกค้า|ลูกค้า(?:ใหม่)?\s|(?:ดู|อนุมัติ|ยกเลิก)(?:ค่ะ|ครับ)?(?=\s|$)|${ISSUER})`;
// "วู่จิน" counts only on its own: "วู่จิน อยู่ที่ไหน" is a question, "สยาม วู่จิน จำกัด" a customer.
const SHORT_ISSUER = String.raw`(?:ไทยแน่\s*)?(?:${ISSUER})(?:\s*(?:นะ)?(?:ค่ะ|คะ|ครับ))?`;
const SHORT_START_RE = new RegExp(String.raw`^${SHORT_ISSUER}\s*(?=$|${NEXT_COMMAND})`, "i");
const NOT_AFTER_COMPANY = String.raw`(?<!บริษัท\s*(?:ไทยแน่\s*)?)`;
const SHORT_INLINE_RE = new RegExp(String.raw`(?<=[\s%])${NOT_AFTER_COMPANY}${SHORT_ISSUER}(?=\s*$|\s+${NEXT_COMMAND})`, "gi");
// After free text (customer, product, reference) it must be followed by another command.
const SHORT_AFTER_TEXT_RE = new RegExp(String.raw`(?<=\s)${NOT_AFTER_COMPANY}${SHORT_ISSUER}(?=\s+${NEXT_COMMAND})`, "gi");

const NAME_RE = /^(ส่วนลด|ราคา|จำนวน|บริษัท|อ้างอิง|เพิ่ม|ลบ|แก้(?:ไข)?(?:ข้อมูล)?ลูกค้า|ลูกค้าใหม่|ลูกค้า|ดู|อนุมัติ|ยกเลิก|pdf)\s*[:：]?\s*([\s\S]*)$/i;

function toCommand(text: string): StaffCommand {
  if (REPLACE_RE.test(text)) return { name: "แก้รายการ", args: text, text };
  const m = NAME_RE.exec(text);
  if (!m) return { name: "บริษัท", args: text, text, shortIssuer: true };
  const name = (m[1].startsWith("แก้") ? "แก้ลูกค้า" : m[1].toLowerCase()) as StaffCommandName;
  return { name, args: m[2].trim(), text };
}

/** Splits a message into commands and the remaining (order / customer) lines. */
export function splitStaffMessage(text: string): { commands: StaffCommand[]; rest: string } {
  const commands: string[] = [];
  const rest: string[] = [];
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (!line) continue;
    // "ดู ราคา ..." / "ดูให้หน่อย": only the bare word is a command.
    let inCommand = SHORT_START_RE.test(line) || START_RE.test(line) && !(isQuestion(line) && !/=/.test(line) && /^(?:ดู|เพิ่ม|ลูกค้า|ยกเลิก|อนุมัติ)/.test(line));
    // A line of only values continues the command above ("ส่วนลด 1=23%" / "3=43%").
    if (!inCommand && commands.length > 0 && /^(?:ส่วนลด|ราคา|จำนวน)/.test(commands[commands.length - 1]) && /^(?:ทั้งหมด|[\d\s,.=%-])+$/.test(line)) {
      commands[commands.length - 1] += ` ${line}`;
      continue;
    }
    if (inCommand && /^ดู\s+\S/.test(line) && ![...line.matchAll(INLINE_RE)].some((m) => m.index > 0)) inCommand = false;
    for (;;) {
      const re = inCommand && /^อ้างอิง/.test(line) ? INLINE_AFTER_REFERENCE_RE : INLINE_RE;
      const freeText = !inCommand || /^(?:อ้างอิง|เพิ่ม|ลูกค้า|แก้|เปลี่ยน)/.test(line);
      const next = [...line.matchAll(re), ...line.matchAll(freeText ? SHORT_AFTER_TEXT_RE : SHORT_INLINE_RE)]
        .filter((m) => m.index > 0)
        .sort((a, b) => a.index - b.index)[0];
      const part = (next ? line.slice(0, next.index) : line).trim();
      if (part) (inCommand ? commands : rest).push(part);
      if (!next) break;
      line = line.slice(next.index);
      inCommand = true;
    }
  }
  return { commands: commands.map(toCommand), rest: rest.join("\n") };
}
