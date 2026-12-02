// Admin group (quote stage 3): setup, sending quote requests to the group, discounts, price
// edits, choosing the issuing company, approval with a BQ number, and rejection.
// Storage and LINE push are injected (AdminDeps), so tests run with an in-memory store.
// Imports use .ts extensions so `node --test` can load this file without a bundler.
import { timingSafeEqual } from "node:crypto";
import { calcQuote, formatBaht, formatQuantity, formatSatang } from "./pricing.ts";
import type { messagingApi } from "@line/bot-sdk";
import type { QuoteItem, QuoteRequest } from "./checkout.ts";
import { COMPANIES as ISSUERS, QUOTE_DEFAULTS as QUOTE_TERMS, parseIssuer, type IssuerKey } from "./companies.ts";

export { parseIssuer };

// ---- Storage / LINE interface ----

export type ApprovedQuote = {
  quoteNo: string; // BQ6911-0001
  requestId: string;
  shortId: number;
  userId: string;
  issuer: IssuerKey;
  issuerLabel: string;
  /** Snapshot of the issuing company at approval time (header of the PDF). */
  issuerCompany: { name: string; address: string; phone: string };
  customer: QuoteRequest["customer"];
  items: (QuoteItem & { discountPercent: number; lineTotal: number })[];
  subtotal: number; // baht
  vat: number;
  total: number;
  reference: string;
  quoteDate: string; // YYYY-MM-DD, Bangkok
  validityDays: number;
  payment: string;
  approvedAt: string; // ISO
};

export interface AdminStore {
  getAdminGroup(): Promise<string | null>;
  setAdminGroup(groupId: string): Promise<void>;
  /** Pending requests, oldest first. */
  listPending(): Promise<QuoteRequest[]>;
  getByShortId(shortId: number): Promise<QuoteRequest | null>;
  /** Gives the request a short id if it has none (requests from before stage 3) and saves it. */
  ensureShortId(req: QuoteRequest): Promise<QuoteRequest>;
  saveRequest(req: QuoteRequest): Promise<void>;
  removePending(requestId: string): Promise<void>;
  /** Atomic counter (Redis INCR) for the BQ sequence of a yymm prefix. */
  nextQuoteSeq(yymm: string): Promise<number>;
  saveApproved(q: ApprovedQuote): Promise<void>;
  getApproved(quoteNo: string): Promise<ApprovedQuote | null>;
}

export type PushMessage = string | messagingApi.FlexMessage;

export type AdminDeps = {
  store: AdminStore;
  /** LINE push (to a group or a user). Must not throw; false = not delivered. */
  push: (to: string, messages: PushMessage[]) => Promise<boolean>;
  /** Creates (or recreates) the PDF and returns its link; null = failed. Must not throw. */
  createPdf: (q: ApprovedQuote) => Promise<string | null>;
  /** Link to the existing PDF (created if missing); null = failed. Must not throw. */
  getPdfLink: (q: ApprovedQuote) => Promise<string | null>;
  setupCode: string | undefined; // env ADMIN_SETUP_CODE
  now?: () => Date;
};

// ---- Text helpers ----

const THAI_DIGITS = "๐๑๒๓๔๕๖๗๘๙";
export const toArabicDigits = (s: string) => s.replace(/[๐-๙]/g, (d) => String(THAI_DIGITS.indexOf(d)));

const MAX_LINE_TEXT = 5_000;

/** Splits long text into LINE-sized messages on line breaks (max 5 per reply/push). */
export function chunkText(text: string, max = MAX_LINE_TEXT): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    const next = cur ? `${cur}\n${line}` : line;
    if (next.length > max && cur) {
      out.push(cur);
      cur = line.slice(0, max);
    } else cur = next.slice(0, max);
  }
  if (cur) out.push(cur);
  return out.slice(0, 5);
}

// ---- Draft calculation (code only, never Gemini) ----

export function calcDraft(items: QuoteItem[]) {
  const q = calcQuote(items.map((i) => ({ unitPrice: i.unitPrice, quantity: i.quantity, discountPercent: i.discountPercent ?? 0 })));
  return q; // satang
}

export function withTotals(req: QuoteRequest): QuoteRequest {
  const q = calcDraft(req.items);
  return { ...req, subtotal: q.subtotal / 100, vat: q.vat / 100, total: q.total / 100 };
}

export function formatItems(items: QuoteItem[]): string[] {
  const q = calcDraft(items);
  return items.map((i, k) => {
    const unit = i.unit ? ` ${i.unit}` : "";
    const disc = i.discountPercent ? ` ลด ${formatQuantity(i.discountPercent)}%` : "";
    const changed = i.listPrice !== undefined && i.listPrice !== i.unitPrice ? ` (เดิม ${formatBaht(i.listPrice)})` : "";
    return `${k + 1}. ${i.name}\n   ${formatQuantity(i.quantity)}${unit} × ${formatBaht(i.unitPrice)}${changed}${disc} = ${formatSatang(q.lineTotals[k])}`;
  });
}

export function formatTotals(items: QuoteItem[]): string[] {
  const q = calcDraft(items);
  return [`รวมเป็นเงิน ${formatSatang(q.subtotal)} บาท`, `VAT 7% ${formatSatang(q.vat)} บาท`, `รวมทั้งสิ้น ${formatSatang(q.total)} บาท`];
}

export const companyLine = (c: QuoteRequest["customer"]) => `${c.companyName}${c.branch ? ` (${c.branch})` : ""}`;

/** Full draft for the admin group (customer details may be shown there). */
export function formatDraft(req: QuoteRequest): string {
  const id = req.shortId ?? "?";
  const c = req.customer;
  return [
    `📋 คำขอใบเสนอราคา #${id}`,
    `ลูกค้า: ${companyLine(c)}`,
    `ที่อยู่: ${c.address}`,
    `โทร: ${c.phone || "-"}`,
    `บริษัทผู้ออกใบ: ${req.issuer ? ISSUERS[req.issuer].label : "ยังไม่เลือก"}`,
    `อ้างอิง: ${req.reference || "-"}`,
    "",
    ...formatItems(req.items),
    "",
    ...formatTotals(req.items),
    "",
    `คำสั่ง: ส่วนลด #${id} 1-2=10% | ราคา #${id} 1=1200 | บริษัท #${id} วู่จิน หรือ เครื่องเย็น | อ้างอิง #${id} ข้อความ | อนุมัติ #${id} | ยกเลิก #${id}`,
  ].join("\n");
}

/** Flex card: quote number, grand total, button to the PDF (and the customer's name for staff). */
export function customerQuoteCard(q: ApprovedQuote, url: string, showCustomer = false): messagingApi.FlexMessage {
  const total = `${formatBaht(q.total)} บาท`;
  return {
    type: "flex",
    altText: `ใบเสนอราคา ${q.quoteNo} ยอดรวมทั้งสิ้น ${total}`,
    contents: {
      type: "bubble",
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        contents: [
          { type: "text", text: "ใบเสนอราคา", weight: "bold", size: "lg" },
          ...(showCustomer ? [{ type: "text" as const, text: companyLine(q.customer), size: "sm", wrap: true }] : []),
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "เลขที่", size: "sm", color: "#888888", flex: 2 },
              { type: "text", text: q.quoteNo, size: "sm", align: "end", flex: 3 },
            ],
          },
          { type: "separator" },
          { type: "text", text: "ยอดรวมทั้งสิ้น", size: "sm", color: "#888888" },
          { type: "text", text: total, weight: "bold", size: "xl", adjustMode: "shrink-to-fit" },
        ],
      },
      footer: {
        type: "box",
        layout: "vertical",
        contents: [{ type: "button", style: "primary", action: { type: "uri", label: "เปิดใบเสนอราคา", uri: url } }],
      },
    },
  };
}

const pdfFailed = (quoteNo: string) => `สร้าง PDF ไม่สำเร็จค่ะ พิมพ์ "pdf ${quoteNo}" เพื่อสร้างใหม่`;

// ---- BQ number ----

/** BQ{yy}{mm}: Thai Buddhist year (2 digits) and month in Bangkok time. Nov 2026 -> "6911". */
export function quoteYYMM(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit" }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value) + 543;
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${String(year % 100).padStart(2, "0")}${month}`;
}

export const formatQuoteNo = (yymm: string, seq: number) => `BQ${yymm}-${String(seq).padStart(4, "0")}`;

function bangkokDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(now); // YYYY-MM-DD
}

/** Takes the next BQ number and stores the approved quote (admin group and staff mode). */
export async function issueQuote(
  req: Omit<QuoteRequest, "status" | "createdAt"> & { issuer: IssuerKey; shortId: number },
  store: Pick<AdminStore, "nextQuoteSeq" | "saveApproved">,
  now: Date,
): Promise<ApprovedQuote> {
  const yymm = quoteYYMM(now);
  const quoteNo = formatQuoteNo(yymm, await store.nextQuoteSeq(yymm));
  const q = calcDraft(req.items);
  const company = ISSUERS[req.issuer];
  const approved: ApprovedQuote = {
    quoteNo,
    requestId: req.requestId,
    shortId: req.shortId,
    userId: req.userId,
    issuer: req.issuer,
    issuerLabel: company.label,
    issuerCompany: { name: company.name, address: company.address, phone: company.phone },
    customer: req.customer,
    items: req.items.map((i, k) => ({ ...i, discountPercent: i.discountPercent ?? 0, lineTotal: q.lineTotals[k] / 100 })),
    subtotal: q.subtotal / 100,
    vat: q.vat / 100,
    total: q.total / 100,
    reference: req.reference ?? "",
    quoteDate: bangkokDate(now),
    validityDays: QUOTE_TERMS.validityDays,
    payment: QUOTE_TERMS.payment,
    approvedAt: now.toISOString(),
  };
  await store.saveApproved(approved);
  return approved;
}

// ---- Commands ----

export const HELP = [
  "คำสั่งกลุ่มแอดมิน:",
  "รายการรอ",
  "ดู #12",
  "ส่วนลด #12 1-2=23% 3=43%  หรือ  ส่วนลด #12 ทั้งหมด=20%",
  "ราคา #12 3=1200",
  "บริษัท #12 วู่จิน  หรือ  วู่จิน #12 / เครื่องเย็น #12",
  "อ้างอิง #12 ข้อความ",
  "อนุมัติ #12",
  "ยกเลิก #12",
  "pdf BQ6911-0001  (สร้าง PDF ใหม่)",
  "ส่งลูกค้า BQ6911-0001  (ส่งใบเสนอราคาให้ลูกค้าอีกครั้ง)",
  "พิมพ์หลายคำสั่งในข้อความเดียวได้",
].join("\n");

const SETUP_RE = /^ตั้งเป็นกลุ่มแอดมิน\s*(\S+)\s*$/;
const COMMAND_RE = /^(รายการรอ|ดู|ส่วนลด|ราคา|บริษัท|อ้างอิง|อนุมัติ|ยกเลิก)\s*([\s\S]*)$/;
const PDF_COMMAND_RE = /^(pdf(?=\s|#|BQ|$)|ส่งลูกค้า)\s*([\s\S]*)$/i;
export const QUOTE_NO_RE = /^#?\s*BQ\s*(\d{4})\s*-\s*(\d{4,})$/i;
const ID_RE = /^#?\s*(\d+)\s*([\s\S]*)$/;

export function codeMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** "1-2=23% 3=43%" -> [{from:1,to:2,value:23},{from:3,to:3,value:43}]; "ทั้งหมด=20%" -> all lines. */
export function parseLineValues(spec: string, lineCount: number, kind: "percent" | "price"): { line: number; value: number }[] | null {
  const s = spec.replace(/,(?=\d{3}(?!\d))/g, ""); // 1,200 -> 1200
  const re = /(ทั้งหมด|\d+(?:\s*-\s*\d+)?)\s*=\s*(\d+(?:\.\d+)?)\s*(%?)/g;
  const out: { line: number; value: number }[] = [];
  for (const m of s.matchAll(re)) {
    const value = Number(m[2]);
    if (kind === "percent" && (value < 0 || value > 100)) return null;
    if (kind === "price" && m[3]) return null;
    let from = 1;
    let to = lineCount;
    if (m[1] !== "ทั้งหมด") {
      const [a, b] = m[1].split("-").map((x) => Number(x.trim()));
      from = a;
      to = b ?? a;
    }
    if (from < 1 || to > lineCount || from > to) return null;
    for (let line = from; line <= to; line++) out.push({ line, value });
  }
  // Everything except separators must have been understood.
  const leftover = s.replace(re, "").replace(/[\s,]/g, "");
  if (out.length === 0 || leftover) return null;
  return out;
}

export type AdminResult = {
  /** true = the bot owns this message (setup command or admin group): never fall back to Gemini. */
  handled: boolean;
  /** Reply in the group (empty = stay silent). */
  messages: string[];
  /** The command was wrong (bad format, unknown id, no issuer...): stops a multi-command message. */
  error?: true;
};

const fail = (text: string): AdminResult => ({ handled: true, messages: [text], error: true });
const silent: AdminResult = { handled: true, messages: [] };
const notMine: AdminResult = { handled: false, messages: [] };

/** Pushes a pending request's draft into the admin group (if one is set). */
export async function sendDraftToAdminGroup(req: QuoteRequest, deps: AdminDeps): Promise<boolean> {
  const groupId = await deps.store.getAdminGroup();
  if (!groupId) return false; // stays in quote:pending until a group is set
  await deps.push(groupId, chunkText(formatDraft(withTotals(req))));
  console.log("QUOTE_DRAFT_SENT", { shortId: req.shortId, itemCount: req.items.length });
  return true;
}

/** "pdf BQ6911-0001" (recreate the PDF) and "ส่งลูกค้า BQ6911-0001" (send the card again). */
async function handlePdfCommand(name: string, arg: string, deps: AdminDeps): Promise<AdminResult> {
  const say = (text: string): AdminResult => ({ handled: true, messages: [text] });
  const m = QUOTE_NO_RE.exec(arg.trim());
  if (!m) return fail(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: ${name} BQ6911-0001`);
  const quoteNo = `BQ${m[1]}-${m[2]}`;
  const q = await deps.store.getApproved(quoteNo);
  if (!q) return fail(`ไม่พบใบเสนอราคา ${quoteNo} ค่ะ`);

  if (name === "pdf") {
    const url = await deps.createPdf(q);
    return say(url ? `สร้าง PDF ${quoteNo} แล้วค่ะ\n${url}` : pdfFailed(quoteNo));
  }
  const url = await deps.getPdfLink(q);
  if (!url) return say(pdfFailed(quoteNo));
  const sent = await deps.push(q.userId, [customerQuoteCard(q, url)]);
  return say(sent ? `ส่งใบเสนอราคา ${quoteNo} ให้ลูกค้าแล้วค่ะ` : `ส่งใบเสนอราคา ${quoteNo} ให้ลูกค้าไม่สำเร็จค่ะ กรุณาลองใหม่อีกครั้ง`);
}

/**
 * A text message in a LINE group. Handles "ตั้งเป็นกลุ่มแอดมิน <code>" in any group and the
 * admin commands in the admin group. Wrong/missing code: silent.
 */
export async function handleGroupText(text: string, groupId: string | undefined, deps: AdminDeps): Promise<AdminResult> {
  const raw = toArabicDigits(text.trim());
  const now = deps.now?.() ?? new Date();

  const setup = SETUP_RE.exec(raw);
  if (setup) {
    const expected = deps.setupCode?.trim();
    if (!groupId || !expected || !codeMatches(setup[1], expected)) return silent;
    await deps.store.setAdminGroup(groupId);
    console.log("ADMIN_GROUP_SET", {});
    // Requests created before the group existed are sent now.
    for (const req of await deps.store.listPending()) {
      await sendDraftToAdminGroup(await deps.store.ensureShortId(req), deps);
    }
    return { handled: true, messages: ["ตั้งเป็นกลุ่มแอดมินเรียบร้อยค่ะ"] };
  }

  const adminGroup = await deps.store.getAdminGroup();
  if (!groupId || adminGroup !== groupId) return notMine;

  // Admin group: only commands get a reply; any other text is ignored.
  const t = expandIssuerShortcut(raw);
  const split = splitCommands(t);
  if (!split) return silent;
  // Chat that merely mentions a command word stays silent; with a real "#n" / BQ number it is an error.
  if (split.prefix && !split.commands.some((c) => /#\s*\d|BQ\s*\d/i.test(c))) return silent;
  if (split.prefix) return fail(`ผิดที่คำสั่ง "${split.prefix}" ค่ะ ไม่รู้จักคำสั่งนี้ ${NOTHING_DONE}`);
  if (split.commands.length > 1) return runBatch(split.commands, deps, now);
  return runCommand(t, deps, now);
}

/** "วู่จิน #3" -> "บริษัท #3 วู่จิน" */
function expandIssuerShortcut(text: string): string {
  return Object.values(ISSUERS).reduce(
    (t, c) =>
      t.replace(
        new RegExp(`(?<=^|[\\s%])(?<!บริษัท\\s*(?:ไทยแน่\\s*)?)(?:ไทยแน่\\s*)?(?:${c.aliases.source})\\s*#\\s*(\\d+)`, "gi"),
        (_, id: string) => `บริษัท #${id} ${c.label}`,
      ),
    text,
  );
}

// ---- Several commands in one message ----

const NOTHING_DONE = "ยังไม่ได้ทำคำสั่งใดในข้อความนี้ค่ะ";
const MAX_FINAL_COMMANDS = 5; // each may create a PDF; the webhook has 30 seconds

const KEYWORDS = "ส่วนลด|ราคา|บริษัท|อ้างอิง|อนุมัติ|ยกเลิก|ดู";
const LINE_START_RE = new RegExp(`^(?:รายการรอ|(?:${KEYWORDS})(?=[\\s#\\d]|$)|(?:pdf|ส่งลูกค้า)(?=[\\s#]|BQ|$))`, "i");
const INLINE_RE = new RegExp(
  `(?:${KEYWORDS})\\s*#?\\s*\\d|(?:pdf|ส่งลูกค้า)\\s*#?\\s*BQ|(?<=\\s)(?:${KEYWORDS}|pdf|ส่งลูกค้า)(?=\\s*$)|(?<=\\s)รายการรอ`,
  "gi",
);
// Inside "อ้างอิง #n <free text>" only an explicit "command #n" starts a new command.
const INLINE_AFTER_REFERENCE_RE = new RegExp(`(?<=\\s)(?:(?:${KEYWORDS})\\s*#\\s*\\d|(?:pdf|ส่งลูกค้า)\\s*BQ)`, "gi");

/** Splits a message into commands. null = no command at the start (ordinary chat). */
export function splitCommands(text: string): { commands: string[]; prefix?: string } | null {
  const commands: string[] = [];
  let prefix = "";
  const current = () => commands[commands.length - 1];
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (!line) continue;
    if (LINE_START_RE.test(line) || (commands.length === 0 && !prefix && (COMMAND_RE.test(line) || PDF_COMMAND_RE.test(line)))) {
      commands.push("");
    } else if (commands.length === 0) {
      prefix ||= line;
      continue;
    }
    if (current()) line = `\n${line}`; // continues the previous command
    for (;;) {
      const isNew = !current();
      const re = (isNew ? line : current()).startsWith("อ้างอิง") ? INLINE_AFTER_REFERENCE_RE : INLINE_RE;
      const next = [...line.matchAll(re)].find((m) => !isNew || m.index > 0);
      if (!next) {
        commands[commands.length - 1] += line;
        break;
      }
      commands[commands.length - 1] += line.slice(0, next.index).trimEnd();
      line = line.slice(next.index);
      commands.push("");
    }
  }
  if (commands.length === 0) return null;
  return prefix ? { commands, prefix } : { commands };
}

/** 0 = edits, 1 = views, 2 = approve / reject, 3 = PDF. Edits always run before approval. */
function phase(command: string): number {
  if (PDF_COMMAND_RE.test(command)) return 3;
  const name = COMMAND_RE.exec(command)?.[1];
  if (name === "อนุมัติ" || name === "ยกเลิก") return 2;
  return name === "ดู" || name === "รายการรอ" ? 1 : 0;
}

/**
 * Runs several commands as one unit: everything is checked against a copy first, and nothing is
 * saved or approved unless every command is valid.
 */
async function runBatch(commands: string[], deps: AdminDeps, now: Date): Promise<AdminResult> {
  const ordered = commands.map((text) => ({ text, phase: phase(text) })).sort((a, b) => a.phase - b.phase); // stable
  const stop = (command: string, reason: string) =>
    fail(`ผิดที่คำสั่ง "${command.replace(/\s+/g, " ").slice(0, 200)}" ค่ะ\n${reason}\n\n${NOTHING_DONE}`);

  const changed = new Map<string, QuoteRequest>(); // requestId -> edited copy
  const draftStore: AdminStore = {
    ...deps.store,
    getByShortId: async (n) => [...changed.values()].find((r) => r.shortId === n) ?? deps.store.getByShortId(n),
    listPending: async () => (await deps.store.listPending()).map((r) => changed.get(r.requestId) ?? r),
    saveRequest: async (r) => void changed.set(r.requestId, r),
  };
  const draftDeps: AdminDeps = { ...deps, store: draftStore };

  const finals = ordered.filter((c) => c.phase >= 2);
  if (finals.length > MAX_FINAL_COMMANDS) {
    return stop(finals[MAX_FINAL_COMMANDS].text, `อนุมัติ/ยกเลิก/pdf/ส่งลูกค้า รวมกันได้ไม่เกิน ${MAX_FINAL_COMMANDS} คำสั่งต่อข้อความค่ะ`);
  }

  const drafts = new Map<string, string>(); // one (latest) text per quote
  const views: string[] = [];
  const closing = new Set<number>();
  for (const c of ordered) {
    if (c.phase <= 1) {
      if (c.text.startsWith("อ้างอิง") && c.text.includes("\n")) return stop(c.text, "ข้อความอ้างอิงต้องอยู่ในบรรทัดเดียวค่ะ");
      const r = await runCommand(c.text, draftDeps, now);
      if (r.error) return stop(c.text, r.messages.join("\n"));
      const id = /^\D+(\d+)/.exec(c.text)?.[1];
      if (c.text.startsWith("รายการรอ")) views.push(r.messages.join("\n"));
      else drafts.set(String(Number(id)), r.messages.join("\n"));
    } else if (c.phase === 2) {
      const r = await checkFinal(c.text, draftDeps);
      if (r.error !== undefined) return stop(c.text, r.error);
      if (closing.has(r.shortId)) return stop(c.text, `มีคำสั่งอนุมัติ/ยกเลิก #${r.shortId} ซ้ำค่ะ`);
      closing.add(r.shortId);
    } else {
      const m = QUOTE_NO_RE.exec(PDF_COMMAND_RE.exec(c.text)![2].trim());
      if (!m) return stop(c.text, "รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: pdf BQ6911-0001");
      const quoteNo = `BQ${m[1]}-${m[2]}`;
      if (!(await deps.store.getApproved(quoteNo))) return stop(c.text, `ไม่พบใบเสนอราคา ${quoteNo} ค่ะ`);
    }
  }

  // Everything is valid: save the edits, then approve / reject, then PDFs.
  for (const r of changed.values()) await deps.store.saveRequest(r);
  const results: string[] = [];
  for (const c of finals) {
    const r = await runCommand(c.text, deps, now);
    results.push(r.messages.join("\n"));
    if (r.error) break;
  }
  for (const id of closing) drafts.delete(String(id)); // the result replaces the draft
  // One message (split only if it exceeds LINE's 5,000-character limit).
  return { handled: true, messages: chunkText([...views, ...drafts.values(), ...results].join("\n\n")) };
}

export const POLITE_RE = /^(?:นะ)?(?:คะ|ค่ะ|ครับ|จ้า)?$/;

/** Checks "อนุมัติ #n" / "ยกเลิก #n" without doing it. */
async function checkFinal(command: string, deps: AdminDeps): Promise<{ shortId: number; error?: undefined } | { error: string }> {
  const [, name, rest] = COMMAND_RE.exec(command)!;
  const idm = ID_RE.exec(rest.trim());
  if (!idm || !POLITE_RE.test(idm[2].trim())) return { error: `รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: ${name} #12` };
  const shortId = Number(idm[1]);
  const req = await deps.store.getByShortId(shortId);
  if (!req) return { error: `ไม่พบคำขอ #${shortId} ค่ะ` };
  if (req.status !== "pending") return { error: closedText(shortId, req) };
  if (name === "อนุมัติ" && !req.issuer) return { error: noIssuerText(shortId) };
  return { shortId };
}

const closedText = (shortId: number, r: QuoteRequest) =>
  `คำขอ #${shortId} ${r.status === "approved" ? `อนุมัติแล้ว (${r.quoteNo})` : "ยกเลิกแล้ว"}ค่ะ`;
const noIssuerText = (shortId: number) =>
  `ยังไม่ได้เลือกบริษัทผู้ออกใบค่ะ พิมพ์ "บริษัท #${shortId} วู่จิน" หรือ "บริษัท #${shortId} เครื่องเย็น" ก่อนอนุมัตินะคะ`;

/** One admin command. */
async function runCommand(t: string, deps: AdminDeps, now: Date): Promise<AdminResult> {
  const pdfCmd = PDF_COMMAND_RE.exec(t);
  if (pdfCmd) return handlePdfCommand(pdfCmd[1].toLowerCase(), pdfCmd[2], deps);
  const cmd = COMMAND_RE.exec(t);
  if (!cmd) return silent;
  const [, name, rest] = cmd;

  if (name === "รายการรอ") {
    const pending = await deps.store.listPending();
    if (pending.length === 0) return { handled: true, messages: ["ไม่มีคำขอที่รออนุมัติค่ะ"] };
    const lines = pending.map((r0) => {
      const r = withTotals(r0);
      const issuer = r.issuer ? ISSUERS[r.issuer].label : "ยังไม่เลือกบริษัท";
      return `#${r.shortId ?? "?"} ${companyLine(r.customer)} · ${r.items.length} รายการ · ${formatBaht(r.total)} บาท · ${issuer}`;
    });
    return { handled: true, messages: chunkText([`คำขอที่รออนุมัติ ${pending.length} รายการ`, ...lines].join("\n")) };
  }

  const idm = ID_RE.exec(rest.trim());
  if (!idm) return fail(HELP);
  const shortId = Number(idm[1]);
  const args = idm[2].trim();
  const found = await deps.store.getByShortId(shortId);
  if (!found) return fail(`ไม่พบคำขอ #${shortId} ค่ะ`);
  if (found.status !== "pending") return fail(closedText(shortId, found));
  if ((name === "อนุมัติ" || name === "ยกเลิก") && !POLITE_RE.test(args)) return fail(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: ${name} #${shortId}`);
  let req = withTotals(found);

  const saveAndShow = async (next: QuoteRequest): Promise<AdminResult> => {
    const updated = withTotals(next);
    await deps.store.saveRequest(updated);
    return { handled: true, messages: chunkText(formatDraft(updated)) };
  };

  switch (name) {
    case "ดู":
      return { handled: true, messages: chunkText(formatDraft(req)) };

    case "ส่วนลด": {
      const values = parseLineValues(args, req.items.length, "percent");
      if (!values) return fail(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: ส่วนลด #${shortId} 1-2=23% 3=43% หรือ ส่วนลด #${shortId} ทั้งหมด=20%`);
      const items = req.items.map((i) => ({ ...i }));
      for (const v of values) items[v.line - 1].discountPercent = v.value;
      return saveAndShow({ ...req, items });
    }

    case "ราคา": {
      const values = parseLineValues(args, req.items.length, "price");
      if (!values) return fail(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: ราคา #${shortId} 3=1200 (ราคาต่อหน่วยก่อน VAT)`);
      const items = req.items.map((i) => ({ ...i }));
      for (const v of values) {
        const item = items[v.line - 1];
        if (item.listPrice === undefined) item.listPrice = item.unitPrice;
        item.unitPrice = v.value;
      }
      return saveAndShow({ ...req, items });
    }

    case "บริษัท": {
      const issuer = parseIssuer(args);
      if (!issuer) return fail(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: บริษัท #${shortId} วู่จิน หรือ บริษัท #${shortId} เครื่องเย็น`);
      return saveAndShow({ ...req, issuer });
    }

    case "อ้างอิง": {
      if (!args) return fail(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: อ้างอิง #${shortId} PO-1234 (พิมพ์ - เพื่อลบ)`);
      return saveAndShow({ ...req, reference: args === "-" ? "" : args.slice(0, 200) });
    }

    case "ยกเลิก": {
      await deps.store.saveRequest({ ...req, status: "rejected", rejectedAt: now.toISOString() });
      await deps.store.removePending(req.requestId);
      console.log("QUOTE_REJECTED", { shortId });
      return { handled: true, messages: [`ยกเลิกคำขอ #${shortId} แล้วค่ะ`] };
    }

    case "อนุมัติ": {
      if (!req.issuer) {
        return fail(noIssuerText(shortId));
      }
      const approved = await issueQuote({ ...req, issuer: req.issuer, shortId }, deps.store, now);
      const { quoteNo } = approved;
      req = { ...req, status: "approved", quoteNo, approvedAt: approved.approvedAt };
      await deps.store.saveRequest(req);
      await deps.store.removePending(req.requestId);
      console.log("QUOTE_APPROVED", { quoteNo, itemCount: approved.items.length, total: approved.total });

      // The quote stays approved even if the PDF or the push fails.
      const url = await deps.createPdf(approved);
      if (!url) {
        return {
          handled: true,
          messages: [`อนุมัติ ${quoteNo} แล้วค่ะ\nแต่${pdfFailed(quoteNo)} แล้วพิมพ์ "ส่งลูกค้า ${quoteNo}" เพื่อส่งให้ลูกค้านะคะ`],
        };
      }
      const sent = await deps.push(req.userId, [customerQuoteCard(approved, url)]);
      const note = sent ? "" : `\nส่งให้ลูกค้าไม่สำเร็จค่ะ พิมพ์ "ส่งลูกค้า ${quoteNo}" เพื่อส่งอีกครั้ง`;
      return { handled: true, messages: [`อนุมัติ ${quoteNo} แล้วค่ะ\n${url}${note}`] };
    }
  }
  return { handled: true, messages: [HELP] };
}
