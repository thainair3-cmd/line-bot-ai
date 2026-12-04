// Staff mode (1:1 chat): staff build, edit and approve quotes for any customer in their own chat.
// Storage, Gemini and PDF are injected (StaffDeps), so tests run in memory.
// Nothing here logs names, addresses, phones, user ids or the setup code.
import { randomBytes } from "node:crypto";
import {
  POLITE_RE,
  QUOTE_NO_RE,
  chunkText,
  codeMatches,
  companyLine,
  customerQuoteCard,
  formatItems,
  formatTotals,
  issueQuote,
  parseLineValues,
  toArabicDigits,
  type AdminStore,
  type ApprovedQuote,
  type PushMessage,
} from "./admin.ts";
import { CART_MAX_LINES, parseChoice, type OrderItem } from "./cart-ops.ts";
import {
  ASK_PHONE,
  extractCustomerRules,
  formatCustomer,
  hasAnyField,
  isEditCustomer,
  isQuoteTrigger,
  mergeDraft,
  readCustomerInfo,
  takeNoPhone,
  splitBranch,
  type Customer,
  type CustomerDraft,
  type QuoteItem,
} from "./checkout.ts";
import { COMPANIES, parseIssuer, type IssuerKey } from "./companies.ts";
import { bookKey, searchBook, type Book, type BookEntry } from "./customer-book.ts";
import { matchProducts, type Product } from "./match.ts";
import { cleanQuery, parseOrderText } from "./order-parse.ts";
import { formatBaht, formatQuantity } from "./pricing.ts";
import {
  cleanName,
  isQuestion,
  parseQuantityAnswer,
  parseStaffOrder,
  REPLACE_RE,
  splitStaffMessage,
  type StaffCommand,
  type StaffItem,
  type StaffOrder,
} from "./staff-parse.ts";

// ---- Types ----

/** at: replaces draft line `at` (0-based) once chosen ("แก้ 2 เป็น ..."), instead of adding at the end. */
type PendingItem = { query: string; quantity: number | null; options: Product[]; at?: number };
type NewOrder = { items: StaffItem[]; name?: string; forceNew?: boolean; info: CustomerDraft };

export type StaffDraft = {
  id: string;
  createdAt: string;
  customer: Customer | null;
  items: QuoteItem[];
  /** Items waiting for a choice between products and/or a quantity. */
  pending: PendingItem[];
  issuer?: IssuerKey;
  /** The issuer came from the customer book (not typed by staff), so a customer change replaces it. */
  issuerFromBook?: boolean;
  reference?: string;
  /** Several (or only similar) customers found in the book. */
  choose?: { name: string; info: CustomerDraft; keys: string[]; total: number };
  /** Customer not in the book: collecting address and phone. */
  newCustomer?: CustomerDraft;
  editing?: boolean;
  /** Approval just stopped because no issuer was chosen: "วู่จิน" continues with this message. */
  retry?: { text: string; at: string };
  /** Another customer's order arrived while this draft is open: waiting for "ทิ้ง / เก็บ". */
  replace?: NewOrder;
};

export interface StaffStore {
  isStaff(userId: string): Promise<boolean>;
  addStaff(userId: string): Promise<void>;
  removeStaff(userId: string): Promise<void>;
  /** Counts registration attempts; false = too many (limits guessing of the code). */
  allowAttempt(userId: string): Promise<boolean>;
  loadDraft(userId: string): Promise<StaffDraft | null>;
  saveDraft(userId: string, draft: StaffDraft): Promise<void>;
  /** Atomically removes the draft; false = it was already gone (e.g. approved twice at once). */
  claimDraft(userId: string): Promise<boolean>;
  loadBook(): Promise<Book>;
  saveBookEntry(key: string, entry: BookEntry, oldKey?: string): Promise<void>;
}

export type StaffDeps = {
  store: StaffStore;
  quotes: Pick<AdminStore, "nextQuoteSeq" | "saveApproved" | "getApproved">;
  products: () => Promise<Product[] | null>;
  /** Gemini: customer details in a message (null = unavailable). */
  extract: (text: string, current: CustomerDraft) => Promise<CustomerDraft | null>;
  /** Gemini: order lines the rules could not read (null = unavailable / not an order). */
  readOrder: (text: string) => Promise<OrderItem[] | null>;
  createPdf: (q: ApprovedQuote) => Promise<string | null>;
  setupCode: string | undefined;
  now?: () => Date;
};

export const STAFF_REPLY = {
  registered: "ลงทะเบียนพนักงานเรียบร้อยค่ะ",
  wrongCode: "รหัสไม่ถูกต้องค่ะ",
  unregistered: "ยกเลิกพนักงานเรียบร้อยค่ะ",
  askCustomer: "ออกใบในนามลูกค้ารายไหนคะ",
  noDraft: "ยังไม่มีร่างใบเสนอราคาค่ะ ส่งรายการสินค้าและชื่อลูกค้าได้เลย เช่น\nL 1/2 10 เส้น\nบจก. ตัวอย่าง",
  cancelled: "ทิ้งร่างใบเสนอราคาแล้วค่ะ",
  noIssuer: 'ยังไม่ได้เลือกบริษัทผู้ออกใบค่ะ พิมพ์ "วู่จิน" หรือ "เครื่องเย็น" เพื่อเลือกและอนุมัติต่อได้เลยค่ะ',
  noProducts: "ขออภัยค่ะ ตอนนี้อ่านรายการสินค้าไม่ได้ชั่วคราว กรุณาลองใหม่อีกครั้งนะคะ",
  unavailable: "ขออภัยค่ะ ระบบขัดข้องชั่วคราว กรุณาลองใหม่อีกครั้งนะคะ",
  useCommands: 'แก้ร่างด้วยคำสั่งได้เลยค่ะ: เพิ่ม <สินค้า จำนวน> | แก้ 2 เป็น <สินค้า> | ลบ 2 | จำนวน 2=50 | ราคา 3=1200 | ส่วนลด ทั้งหมด=10% | ดู | ยกเลิก',
} as const;
const COMMAND_HELP =
  "คำสั่ง: ส่วนลด ทั้งหมด=10% หรือ 1-2=23% | ราคา 3=1200 | จำนวน 2=50 | วู่จิน หรือ เครื่องเย็น (เลือกบริษัท) | อ้างอิง ข้อความ | เพิ่ม <สินค้า จำนวน> | แก้ 2 เป็น <สินค้า> | ลบ 2 | แก้ลูกค้า | ดู | อนุมัติ | ยกเลิก";
const RETRY_WINDOW_MS = 30 * 60 * 1000;
const NOTHING_DONE = "ยังไม่ได้ทำคำสั่งใดในข้อความนี้ค่ะ";

// ---- Registration ----

const REGISTER_RE = /^\s*ลงทะเบียนพนักงาน\s*(\S*)\s*$/;
const UNREGISTER_RE = /^\s*ยกเลิก(?:การเป็น)?พนักงาน\s*$/;
const LIST_RE = /^\s*รายชื่อลูกค้า\s*(?:ค่ะ|ครับ)?\s*$/;

async function handleRegistration(userId: string, text: string, deps: StaffDeps): Promise<string | null> {
  const m = REGISTER_RE.exec(text);
  if (!m) return null;
  const expected = deps.setupCode?.trim();
  const allowed = await deps.store.allowAttempt(userId);
  if (!allowed || !expected || !codeMatches(m[1], expected)) return STAFF_REPLY.wrongCode;
  await deps.store.addStaff(userId);
  console.log("STAFF_REGISTERED", {});
  return STAFF_REPLY.registered;
}

// ---- Draft text ----

export function formatStaffDraft(d: StaffDraft): string {
  return [
    "📝 ร่างใบเสนอราคา",
    ...(d.customer
      ? [`ลูกค้า: ${companyLine(d.customer)}`, `ที่อยู่: ${d.customer.address}`, `โทร: ${d.customer.phone || "-"}`]
      : ["ลูกค้า: ยังไม่ระบุ"]),
    `บริษัทผู้ออกใบ: ${d.issuer ? COMPANIES[d.issuer].label + (d.issuerFromBook ? " (ตามสมุดลูกค้า)" : "") : "ยังไม่เลือก"}`,
    ...(d.reference ? [`อ้างอิง: ${d.reference}`] : []),
    "",
    ...(d.items.length > 0 ? [...formatItems(d.items), "", ...formatTotals(d.items)] : ["ยังไม่มีรายการสินค้า"]),
    "",
    COMMAND_HELP,
  ].join("\n");
}

/** What the bot is waiting for (one question at a time), or null when the draft is complete. */
function question(d: StaffDraft, book: Book): string | null {
  if (d.replace) {
    return `มีร่างของ ${d.customer ? companyLine(d.customer) : "ลูกค้ารายเดิม"} (${d.items.length} รายการ) ที่ยังไม่อนุมัติค่ะ จะทิ้งร่างเดิมแล้วเริ่มร่างใหม่ไหมคะ (ทิ้ง / เก็บ)`;
  }
  const p = d.pending[0];
  if (p && p.options.length > 1) {
    const options = p.options.slice(0, 10).map((o, i) => `${i + 1}) ${o.name} (${formatBaht(o.price)}${o.unit ? `/${o.unit}` : ""})`);
    const more = p.options.length > 10 ? [`และอีก ${p.options.length - 10} รายการ`] : [];
    return [`“${p.query}” มีหลายรายการค่ะ พิมพ์หมายเลขที่ต้องการ หรือ 0 = ข้ามรายการนี้`, ...options, ...more].join("\n");
  }
  if (p) return `“${p.options[0].name}” จำนวนเท่าไหร่คะ (พิมพ์จำนวน หรือ "อย่างละ N" ให้ทุกรายการ)`;
  if (d.choose) {
    const options = d.choose.keys.map((k, i) => `${i + 1}) ${book[k] ? companyLine(book[k]) : "-"}`);
    const more = d.choose.total > d.choose.keys.length ? [`และอีก ${d.choose.total - d.choose.keys.length} ราย พิมพ์ "ลูกค้า <ชื่อเต็ม>" เพื่อระบุให้ชัดขึ้น`] : [];
    return [`“${d.choose.name}” คือลูกค้ารายไหนคะ พิมพ์หมายเลข หรือ 0 = ลูกค้าใหม่`, ...options, ...more].join("\n");
  }
  if (d.newCustomer) {
    const needPhone = d.newCustomer.phone == null;
    const intro = `ลูกค้าใหม่ “${d.newCustomer.companyName}” ยังไม่มีในสมุดรายชื่อค่ะ`;
    if (d.newCustomer.address) return `${intro}\n${ASK_PHONE}`;
    return `${intro} รบกวนแจ้งที่อยู่${needPhone ? " และ เบอร์โทร (ถ้าไม่มีเบอร์ พิมพ์ ไม่มีเบอร์)" : ""}`;
  }
  if (d.editing && d.customer) {
    return `ข้อมูลลูกค้าปัจจุบันค่ะ\n${formatCustomer(d.customer)}\n\nพิมพ์เฉพาะข้อมูลที่ต้องการแก้ได้เลยค่ะ (พิมพ์ "ยกเลิก" เพื่อไม่แก้)`;
  }
  if (!d.customer) return STAFF_REPLY.askCustomer;
  return null;
}

// ---- Working copy: nothing is stored until every step succeeded ----

class CommandError extends Error {
  noIssuer = false;
}

function noIssuerError(): CommandError {
  const err = new CommandError(STAFF_REPLY.noIssuer);
  err.noIssuer = true;
  return err;
}

class Work {
  draft: StaffDraft | null;
  notes: string[] = [];
  bookWrites: { key: string; entry: BookEntry; oldKey?: string; isNew: boolean }[] = [];
  private book: Book | null = null;
  readonly deps: StaffDeps;
  readonly now: Date;

  constructor(draft: StaffDraft | null, deps: StaffDeps) {
    this.draft = draft ? structuredClone(draft) : null;
    this.deps = deps;
    this.now = deps.now?.() ?? new Date();
  }

  need(): StaffDraft {
    if (!this.draft) throw new CommandError(STAFF_REPLY.noDraft);
    return this.draft;
  }

  start(): StaffDraft {
    this.draft = { id: `SQ-${randomBytes(6).toString("hex")}`, createdAt: this.now.toISOString(), customer: null, items: [], pending: [] };
    return this.draft;
  }

  async loadBook(): Promise<Book> {
    this.book ??= { ...(await this.deps.store.loadBook()) };
    return this.book;
  }

  async writeBook(customer: Customer, oldKey?: string, issuer?: IssuerKey): Promise<void> {
    const book = await this.loadBook();
    const key = bookKey(customer);
    const keptIssuer = issuer ?? book[oldKey ?? key]?.issuer;
    const entry: BookEntry = {
      companyName: customer.companyName,
      branch: customer.branch,
      address: customer.address,
      phone: customer.phone,
      updatedAt: this.now.toISOString(),
      ...(keptIssuer ? { issuer: keptIssuer } : {}),
    };
    const moved = oldKey !== undefined && oldKey !== key;
    if (moved && book[key]) throw new CommandError("มีลูกค้าชื่อนี้ในสมุดรายชื่ออยู่แล้วค่ะ");
    this.bookWrites.push({ key, entry, oldKey: moved ? oldKey : undefined, isNew: !book[key] && !(oldKey && book[oldKey]) });
    if (moved) delete book[oldKey];
    book[key] = entry;
  }

  async commit(userId: string): Promise<void> {
    for (const w of this.bookWrites) {
      await this.deps.store.saveBookEntry(w.key, w.entry, w.oldKey);
      console.log("CUSTOMER_BOOK_SAVED", { isNew: w.isNew });
    }
    this.bookWrites = [];
    if (this.draft) await this.deps.store.saveDraft(userId, this.draft);
  }
}

// ---- Customers ----

/** A company typed by staff always wins; otherwise the issuer follows the customer's book entry. */
function useCustomer(d: StaffDraft, c: Customer & { issuer?: IssuerKey }): void {
  d.customer = { companyName: c.companyName, branch: c.branch, address: c.address, phone: c.phone };
  if (!d.issuer || d.issuerFromBook) {
    if (c.issuer) {
      d.issuer = c.issuer;
      d.issuerFromBook = true;
    } else {
      delete d.issuer;
      delete d.issuerFromBook;
    }
  }
  delete d.choose;
  delete d.newCustomer;
  delete d.editing;
}

async function setNewCustomer(w: Work, d: StaffDraft, info: CustomerDraft): Promise<void> {
  delete d.choose;
  d.customer = null;
  const c: Customer = {
    companyName: info.companyName ?? "",
    branch: info.branch ?? "",
    address: info.address ?? "",
    phone: info.phone ?? "",
  };
  // Never a second entry for a company already in the book (e.g. another staff member just added it).
  const existing = (await w.loadBook())[bookKey(c)];
  if (existing) {
    useCustomer(d, existing);
    w.notes.push('มีลูกค้ารายนี้ในสมุดแล้ว ใช้ข้อมูลเดิมค่ะ ถ้าต้องการเปลี่ยนพิมพ์ "แก้ลูกค้า"');
    return;
  }
  if (!c.address || info.phone == null) {
    d.newCustomer = info;
    return;
  }
  await w.writeBook(c);
  useCustomer(d, c);
  w.notes.push("บันทึกลูกค้าใหม่ลงสมุดรายชื่อแล้วค่ะ");
}

async function setCustomerByName(w: Work, d: StaffDraft, rawName: string, info: CustomerDraft, forceNew = false): Promise<void> {
  const { name, branch } = splitBranch(cleanName(rawName));
  if (!name) throw new CommandError("รบกวนระบุชื่อลูกค้าค่ะ ตัวอย่าง: ลูกค้า บจก. ตัวอย่าง");
  delete d.newCustomer;
  delete d.editing;
  const newInfo: CustomerDraft = { ...info, companyName: name, branch: branch ?? info.branch ?? "" };
  if (forceNew) return setNewCustomer(w, d, newInfo);

  const book = await w.loadBook();
  const found = searchBook(name, branch ?? "", book);
  console.log("CUSTOMER_BOOK_MATCH", { matches: found.keys.length });
  if (found.keys.length === 0) return setNewCustomer(w, d, newInfo);
  if (found.keys.length === 1 && found.sure) {
    useCustomer(d, book[found.keys[0]]);
    const differs = (["address", "phone"] as const).some((f) => info[f] && info[f] !== d.customer?.[f]);
    if (differs) w.notes.push('ใช้ที่อยู่และเบอร์จากสมุดรายชื่อค่ะ ถ้าต้องการเปลี่ยนพิมพ์ "แก้ลูกค้า"');
    return;
  }
  d.customer = null;
  d.choose = { name, info: newInfo, keys: found.keys.slice(0, 9), total: found.keys.length };
}

async function editCustomer(w: Work, d: StaffDraft, update: CustomerDraft): Promise<void> {
  if (!d.customer) throw new CommandError("ยังไม่ได้เลือกลูกค้าในร่างนี้ค่ะ");
  const oldKey = bookKey(d.customer);
  const next = mergeDraft(d.customer, update) as Customer;
  await w.writeBook(next, oldKey);
  useCustomer(d, (await w.loadBook())[bookKey(next)]); // the saved entry keeps its issuer
  w.notes.push("แก้ข้อมูลลูกค้าในสมุดรายชื่อแล้วค่ะ");
}

const extractInfo = (w: Work, text: string, current: CustomerDraft, allowBareNoPhone = false): Promise<CustomerDraft> =>
  readCustomerInfo(text, allowBareNoPhone, (t) => w.deps.extract(t, current));

/** Whether an order for `name` belongs to the open draft's customer. */
function sameCustomer(d: StaffDraft, name: string): boolean {
  if (!d.customer) return true; // the draft has no customer yet
  const { name: n, branch } = splitBranch(cleanName(name));
  return searchBook(n, branch ?? "", { current: { ...d.customer, updatedAt: "" } }).keys.length > 0;
}

// ---- Items ----

function addLine(d: StaffDraft, p: Product, quantity: number, at?: number): void {
  const existing = d.items.find((i) => i.code === p.code && i.name === p.name);
  if (existing) existing.quantity += quantity;
  else if (d.items.length >= CART_MAX_LINES) throw new CommandError(`ร่างมีครบ ${CART_MAX_LINES} รายการแล้วค่ะ`);
  else d.items.splice(at ?? d.items.length, 0, { code: p.code, name: p.name, unit: p.unit, quantity, unitPrice: p.price });
}

/** "แก้ 2 เป็น K 3/8": new product on line `index`, same quantity unless a new one was typed. */
function replaceLine(d: StaffDraft, index: number, query: string, options: Product[], quantity: number | null): void {
  const old = d.items[index];
  const qty = quantity ?? old.quantity;
  d.items.splice(index, 1);
  if (options.length === 1) {
    addLine(d, options[0], qty, index);
    const line = d.items.find((i) => i.code === options[0].code && i.name === options[0].name)!;
    if (old.discountPercent !== undefined) line.discountPercent ??= old.discountPercent;
  } else d.pending.unshift({ query, quantity: qty, options, at: index }); // asked next
}

/** "แก้เป็น <สินค้า>" / "แก้ 2 เป็น <สินค้า> [จำนวน]". */
async function replaceItem(w: Work, text: string): Promise<void> {
  const d = w.need();
  const m = REPLACE_RE.exec(text);
  const what = m?.[2].trim() ?? "";
  const example = "รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: แก้เป็น K 1/2 หรือ แก้ 2 เป็น K 3/8 20 เส้น";
  const parsed = parseOrderText(what);
  if (!what || parsed.length > 1) throw new CommandError(example);
  const item = parsed[0] ?? { query: cleanQuery(what), quantity: null };
  if (!item.query) throw new CommandError(example);
  const quantity = item.quantity ?? null;
  if (quantity !== null && !(quantity > 0 && quantity <= 1_000_000)) throw new CommandError(`จำนวนของ “${item.query}” ไม่ถูกต้องค่ะ`);
  const products = await w.deps.products();
  if (!products) throw new CommandError(STAFF_REPLY.noProducts);
  const found = matchProducts(item.query, products, item.unit);
  if (found.kind === "none") throw new CommandError(`ไม่พบสินค้า “${item.query}” ในรายการค่ะ`);
  const options = found.kind === "one" ? [found.product] : found.products;

  if (m?.[1]) {
    const n = Number(m[1]);
    if (n < 1 || n > d.items.length) throw new CommandError(`ไม่มีรายการที่ ${n} ในร่างค่ะ`);
    return replaceLine(d, n - 1, item.query, options, quantity);
  }
  // The item the bot is asking about right now ("มีหลายรายการค่ะ ..."), else the only line.
  const p = d.pending[0];
  if (p) d.pending[0] = { ...p, query: item.query, options, quantity: quantity ?? p.quantity };
  else if (d.items.length === 1) replaceLine(d, 0, item.query, options, quantity);
  else if (d.items.length === 0) throw new CommandError("ร่างยังไม่มีรายการสินค้าค่ะ");
  else throw new CommandError(`ร่างมี ${d.items.length} รายการค่ะ จะแก้บรรทัดไหนคะ ตัวอย่าง: แก้ 2 เป็น ${item.query}`);
}

async function addItems(w: Work, d: StaffDraft, items: StaffItem[], strict: boolean): Promise<void> {
  const products = await w.deps.products();
  if (!products) throw new CommandError(STAFF_REPLY.noProducts);
  for (const item of items) {
    const m = matchProducts(item.query, products, item.unit);
    if (m.kind === "none") {
      const msg = `ไม่พบสินค้า “${item.query}” ในรายการค่ะ`;
      if (strict) throw new CommandError(msg);
      w.notes.push(msg);
      continue;
    }
    const quantity = item.quantity;
    if (quantity !== null && !(quantity > 0 && quantity <= 1_000_000)) throw new CommandError(`จำนวนของ “${item.query}” ไม่ถูกต้องค่ะ`);
    if (m.kind === "one" && quantity !== null) addLine(d, m.product, quantity);
    else d.pending.push({ query: item.query, quantity, options: m.kind === "one" ? [m.product] : m.products });
  }
}

/** First pending item: move it to the draft once both product and quantity are known. */
function settlePending(d: StaffDraft): void {
  while (d.pending.length > 0) {
    const p = d.pending[0];
    if (p.options.length !== 1 || p.quantity === null) return;
    d.pending.shift();
    addLine(d, p.options[0], p.quantity, p.at);
  }
}

/** Reads the order; Gemini helps only when the rules did not understand every line. */
async function readOrder(w: Work, text: string): Promise<StaffOrder> {
  const products = (await w.deps.products()) ?? [];
  const o = parseStaffOrder(text, products);
  const known = (q: string, unit?: string) => matchProducts(q, products, unit).kind !== "none";
  if (o.items.length > 0 && (o.unknown.length > 0 || o.items.some((i) => !known(i.query, i.unit)))) {
    const read = (await w.deps.readOrder(text))?.filter((i) => i.query?.trim()) ?? [];
    if (read.length >= o.items.length && read.every((i) => known(i.query))) {
      o.items = read.map((i) => ({ query: i.query, quantity: i.quantity ?? o.each ?? null }));
      o.unknown = [];
    }
  }
  return o;
}

/** An order (items + maybe a customer) for the open draft, a new draft, or the "replace?" question. */
async function applyOrder(w: Work, order: NewOrder, strict: boolean): Promise<void> {
  const open = w.draft;
  if (open && order.name && order.items.length > 0 && open.items.length + open.pending.length > 0 && !sameCustomer(open, order.name)) {
    if (strict) throw new CommandError("ยังมีร่างของลูกค้ารายอื่นที่ยังไม่อนุมัติค่ะ อนุมัติหรือยกเลิกร่างเดิมก่อนนะคะ");
    open.replace = order;
    return;
  }
  const d = open ?? w.start();
  if (order.items.length > 0) await addItems(w, d, order.items, strict);
  if (order.name && !(open?.customer && sameCustomer(open, order.name) && order.items.length > 0)) {
    await setCustomerByName(w, d, order.name, order.info, order.forceNew);
  }
}

function toNewOrder(w: Work, o: StaffOrder, strict: boolean): NewOrder {
  if (o.unknown.length > 0) {
    if (strict) throw new CommandError(`ไม่เข้าใจ “${o.unknown[0]}” ค่ะ`);
    w.notes.push(...o.unknown.map((u) => `ไม่เข้าใจ “${u}” จึงยังไม่ได้ใส่ในร่างค่ะ`));
  }
  if (o.names.length > 1) {
    const text = `พบชื่อลูกค้ามากกว่า 1 บรรทัดค่ะ (${o.names.map((n) => `“${n}”`).join(", ")})`;
    if (strict) throw new CommandError(text);
    w.notes.push(`${text} ใช้ “${o.names[0]}” ถ้าไม่ใช่พิมพ์ "ลูกค้า <ชื่อ>"`);
  }
  return { items: o.items, name: o.names[0], info: { address: o.address, phone: o.phone } };
}

// ---- Commands ----

function checkApprove(d: StaffDraft): IssuerKey {
  if (d.replace) throw new CommandError("รบกวนตอบก่อนว่าจะทิ้งร่างเดิมหรือเก็บไว้ค่ะ (ทิ้ง / เก็บ)");
  if (d.pending.length > 0) throw new CommandError(`รายการ “${d.pending[0].query}” ยังไม่ครบค่ะ`);
  if (!d.customer) throw new CommandError("ข้อมูลลูกค้ายังไม่ครบค่ะ");
  if (d.items.length === 0) throw new CommandError("ร่างยังไม่มีรายการสินค้าค่ะ");
  if (!d.issuer) throw noIssuerError();
  return d.issuer;
}

/** Adds run first, then edits, and deletes last, so line numbers are the ones on the draft shown. */
const PHASE: Record<StaffCommand["name"], number> = {
  ลูกค้า: 0, ลูกค้าใหม่: 0, เพิ่ม: 0, ส่วนลด: 1, ราคา: 1, จำนวน: 1, บริษัท: 1, อ้างอิง: 1, แก้รายการ: 1, แก้ลูกค้า: 1, ลบ: 2, ดู: 3, อนุมัติ: 4, ยกเลิก: 4, pdf: 4,
};

async function runCommand(w: Work, c: StaffCommand): Promise<void> {
  const bad = (example: string) => new CommandError(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: ${example}`);
  switch (c.name) {
    case "ลูกค้า":
    case "ลูกค้าใหม่": {
      if (!c.args) throw bad("ลูกค้า บจก. ตัวอย่าง");
      const info = extractCustomerRules(c.args);
      if (takeNoPhone(c.args, false).noPhone) info.phone = "";
      await setCustomerByName(w, w.draft ?? w.start(), c.args.split("\n")[0], { address: info.address, phone: info.phone }, c.name === "ลูกค้าใหม่");
      return;
    }
    case "เพิ่ม": {
      const o = await readOrder(w, c.args);
      // "เพิ่ม ข้องอ 90 1/2" without a recognised quantity still names a product.
      const items = o.items.length > 0 ? o.items : [{ query: c.args, quantity: null }];
      if (!c.args || (o.items.length > 0 && (o.unknown.length > 0 || o.names.length > 0))) throw bad("เพิ่ม L 1/2 10 เส้น");
      await addItems(w, w.draft ?? w.start(), items, true);
      return;
    }
    case "ส่วนลด":
    case "ราคา":
    case "จำนวน": {
      const d = w.need();
      const values = parseLineValues(c.args, d.items.length, c.name === "ส่วนลด" ? "percent" : "price");
      if (!values || (c.name === "จำนวน" && values.some((v) => !(v.value > 0 && v.value <= 1_000_000)))) {
        throw bad(c.name === "ส่วนลด" ? "ส่วนลด 1-2=23% 3=43% หรือ ส่วนลด ทั้งหมด=10%" : c.name === "ราคา" ? "ราคา 3=1200 (ราคาต่อหน่วยก่อน VAT)" : "จำนวน 2=50");
      }
      for (const v of values) {
        const item = d.items[v.line - 1];
        if (c.name === "ส่วนลด") item.discountPercent = v.value;
        else if (c.name === "จำนวน") item.quantity = v.value;
        else {
          item.listPrice ??= item.unitPrice;
          item.unitPrice = v.value;
        }
      }
      return;
    }
    case "บริษัท": {
      const issuer = parseIssuer(c.args);
      if (!issuer) throw bad("บริษัท วู่จิน หรือ บริษัท เครื่องเย็น");
      const d = w.need();
      d.issuer = issuer;
      delete d.issuerFromBook;
      return;
    }
    case "อ้างอิง":
      if (!c.args) throw bad("อ้างอิง PO-1234 (พิมพ์ - เพื่อลบ)");
      w.need().reference = c.args === "-" ? "" : c.args.slice(0, 200);
      return;
    case "ลบ": {
      const d = w.need();
      const list = c.args.replace(/^รายการ(?:ที่)?\s*/, "");
      if (!/^\d+(?:[\s,]+\d+)*\s*(?:นะ)?(?:คะ|ค่ะ|ครับ)?$/.test(list)) throw bad("ลบ 2 หรือ ลบ 2,3");
      const lines = new Set((list.match(/\d+/g) ?? []).map(Number));
      for (const n of lines) if (n < 1 || n > d.items.length) throw new CommandError(`ไม่มีรายการที่ ${n} ในร่างค่ะ`);
      d.items = d.items.filter((_, i) => !lines.has(i + 1));
      return;
    }
    case "แก้รายการ":
      return replaceItem(w, c.text);
    case "แก้ลูกค้า": {
      const d = w.need();
      if (!d.customer) throw new CommandError("ยังไม่ได้เลือกลูกค้าในร่างนี้ค่ะ");
      if (!c.args) {
        d.editing = true;
        return;
      }
      const update = await extractInfo(w, c.args, d.customer);
      if (!hasAnyField(update)) throw bad("แก้ลูกค้า เบอร์ 02-123-4567");
      await editCustomer(w, d, update);
      return;
    }
    case "ดู":
      w.need();
      return;
  }
}

async function approve(userId: string, w: Work): Promise<PushMessage[]> {
  const d = w.need();
  const issuer = checkApprove(d);
  // Remember the issuer so this customer's next quote picks it automatically.
  const entry = (await w.loadBook())[bookKey(d.customer!)];
  if (entry && entry.issuer !== issuer) await w.writeBook(entry, undefined, issuer);
  await w.commit(userId); // keeps this message's edits if a later step fails
  if (!(await w.deps.store.claimDraft(userId))) return [STAFF_REPLY.noDraft];
  let q: ApprovedQuote;
  try {
    q = await issueQuote(
      { requestId: d.id, shortId: 0, userId, customer: d.customer!, items: d.items, subtotal: 0, vat: 0, total: 0, issuer, reference: d.reference },
      w.deps.quotes,
      w.now,
    );
  } catch (err) {
    await w.deps.store.saveDraft(userId, d);
    throw err;
  }
  console.log("STAFF_QUOTE_APPROVED", { quoteNo: q.quoteNo, itemCount: q.items.length, total: q.total });
  const url = await w.deps.createPdf(q);
  return url
    ? [customerQuoteCard(q, url, true)]
    : [`อนุมัติ ${q.quoteNo} แล้วค่ะ แต่สร้าง PDF ไม่สำเร็จ พิมพ์ "pdf ${q.quoteNo}" เพื่อสร้างใหม่`];
}

async function runPdf(c: StaffCommand, deps: StaffDeps): Promise<PushMessage[]> {
  const m = QUOTE_NO_RE.exec(c.args);
  if (!m) throw new CommandError("รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: pdf BQ6911-0001");
  const quoteNo = `BQ${m[1]}-${m[2]}`;
  const q = await deps.quotes.getApproved(quoteNo);
  if (!q) throw new CommandError(`ไม่พบใบเสนอราคา ${quoteNo} ค่ะ`);
  const url = await deps.createPdf(q);
  return [url ? customerQuoteCard(q, url, true) : `สร้าง PDF ไม่สำเร็จค่ะ พิมพ์ "pdf ${quoteNo}" เพื่อลองใหม่`];
}

/** Notes, then the open question or the latest draft. */
async function show(w: Work, forceDraft = false): Promise<PushMessage[]> {
  const d = w.draft;
  if (!d) return [STAFF_REPLY.noDraft];
  settlePending(d);
  const q = question(d, d.choose ? await w.loadBook() : {});
  const parts = [...w.notes];
  if (!q || forceDraft) parts.push(formatStaffDraft(d));
  if (q) parts.push(q);
  return chunkText(parts.join("\n\n"));
}

/** Commands (one or many). All are checked on a copy first: one mistake = nothing is done. */
async function runCommands(userId: string, w: Work, commands: StaffCommand[], rest: string): Promise<PushMessage[]> {
  const batch = commands.length > 1 || rest !== "";
  const guard = async <T>(text: string, fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof CommandError) || !batch) throw err;
      const wrapped = new CommandError(`ผิดที่คำสั่ง "${text.replace(/\s+/g, " ").slice(0, 200)}" ค่ะ\n${err.message}\n\n${NOTHING_DONE}`);
      wrapped.noIssuer = err.noIssuer;
      throw wrapped;
    }
  };
  for (const c of commands) {
    const bare = c.name === "ดู" || c.name === "อนุมัติ" || c.name === "ยกเลิก";
    if (bare && !POLITE_RE.test(c.args)) await guard(c.text, () => Promise.reject(new CommandError(`รูปแบบไม่ถูกต้องค่ะ ตัวอย่าง: ${c.name}`)));
    if (batch && (c.name === "ยกเลิก" || c.name === "pdf")) await guard(c.text, () => Promise.reject(new CommandError(`คำสั่ง ${c.name} ต้องส่งแยกข้อความเดียวค่ะ`)));
  }
  const issuers = new Set(commands.filter((c) => c.name === "บริษัท").map((c) => parseIssuer(c.args)));
  if (issuers.size > 1) await guard(commands.filter((c) => c.name === "บริษัท").at(-1)!.text, () => Promise.reject(new CommandError("เลือกบริษัทผู้ออกใบได้บริษัทเดียวค่ะ")));
  const first = commands[0];
  if (first.name === "pdf") return runPdf(first, w.deps);
  if (first.name === "ยกเลิก") {
    const d = w.need();
    if (d.editing) {
      delete d.editing;
      w.notes.push("ไม่แก้ข้อมูลลูกค้าแล้วค่ะ");
      await w.commit(userId);
      return show(w);
    }
    await w.deps.store.claimDraft(userId);
    return [STAFF_REPLY.cancelled];
  }

  if (rest) {
    await guard(rest, async () => {
      const o = await readOrder(w, rest);
      const order = toNewOrder(w, o, true);
      const named = commands.find((c) => c.name === "ลูกค้า" || c.name === "ลูกค้าใหม่");
      if (order.items.length > 0) {
        // "ลูกค้า X" in the same message decides whose order this is.
        if (named) {
          commands = commands.filter((c) => c !== named);
          await applyOrder(w, { ...order, name: named.args, forceNew: named.name === "ลูกค้าใหม่" }, commands.length > 0);
        } else await applyOrder(w, order, true);
      } else if (w.draft?.newCustomer && !order.name && (o.address || o.phone !== undefined)) {
        await setNewCustomer(w, w.draft, mergeDraft(w.draft.newCustomer, order.info));
      } else if (named && !order.name && (o.address || o.phone !== undefined)) {
        commands = commands.filter((c) => c !== named);
        await setCustomerByName(w, w.draft ?? w.start(), named.args, order.info, named.name === "ลูกค้าใหม่");
      } else if (order.name && w.draft && !w.draft.customer) {
        await setCustomerByName(w, w.draft, order.name, order.info);
      } else throw new CommandError("ไม่รู้จักคำสั่งนี้ค่ะ");
    });
  }
  const ordered = [...commands].sort((a, b) => PHASE[a.name] - PHASE[b.name]); // stable
  // Several "ลบ" in one message use the numbers on the draft shown: highest lines first.
  const deletes = ordered.filter((c) => c.name === "ลบ");
  if (deletes.length > 1) {
    const merged: StaffCommand = { name: "ลบ", args: deletes.map((c) => c.args).join(","), text: deletes.map((c) => c.text).join(" ") };
    ordered.splice(ordered.indexOf(deletes[0]), deletes.length, merged);
  }
  for (const c of ordered) {
    if (w.draft) settlePending(w.draft);
    if (c.name === "อนุมัติ") await guard(c.text, () => checkApprove(w.need()));
    else await guard(c.text, () => runCommand(w, c));
  }
  if (ordered.some((c) => c.name === "อนุมัติ")) return approve(userId, w);
  const reply = await show(w, ordered.some((c) => c.name === "ดู"));
  await w.commit(userId);
  return reply;
}

// ---- Answers to the open question ----

const DISCARD_RE = /^\s*(?:ทิ้ง(?:ร่าง(?:เดิม)?)?|ใช่|ตกลง|ได้|ok|โอเค|yes)\s*(?:ค่ะ|คะ|ครับ|เลย)*\s*$/i;
const KEEP_RE = /^\s*(?:เก็บ(?:ไว้|ร่าง(?:เดิม)?)?|ไม่(?:ทิ้ง|ใช่|ต้อง)?|no)\s*(?:ค่ะ|คะ|ครับ)*\s*$/i;

/** true = the message answered the question. */
async function answer(w: Work, text: string): Promise<boolean> {
  const d = w.draft;
  if (!d) return false;
  if (d.replace) {
    const order = d.replace;
    if (DISCARD_RE.test(text)) {
      w.start();
      await applyOrder(w, order, false);
      return true;
    }
    if (KEEP_RE.test(text)) {
      delete d.replace;
      w.notes.push("เก็บร่างเดิมไว้ค่ะ (ไม่ได้ใช้รายการที่ส่งมาใหม่)");
      return true;
    }
    return false;
  }
  const choice = /^\s*0\s*$/.test(text) ? 0 : parseChoice(text);
  const p = d.pending[0];
  if (p && p.options.length > 1) {
    if (choice === null) return false;
    if (choice === 0) d.pending.shift();
    else if (choice > Math.min(10, p.options.length)) w.notes.push(`รบกวนเลือกหมายเลข 0-${Math.min(10, p.options.length)} นะคะ`);
    else p.options = [p.options[choice - 1]];
    return true;
  }
  if (p) {
    const qty = parseQuantityAnswer(text);
    if (!qty) return false;
    if (qty.all) for (const x of d.pending) x.quantity ??= qty.quantity;
    else p.quantity = qty.quantity;
    return true;
  }
  if (d.choose) {
    if (choice === null) return false;
    const { keys, info } = d.choose;
    if (choice === 0) await setNewCustomer(w, d, info);
    else {
      const entry = (await w.loadBook())[keys[choice - 1]];
      if (entry) useCustomer(d, entry);
      else w.notes.push(`รบกวนเลือกหมายเลข 0-${keys.length} นะคะ`);
    }
    return true;
  }
  if (isQuestion(text)) return false;
  if (d.newCustomer) {
    const { address, phone, branch } = await extractInfo(w, text, d.newCustomer, d.newCustomer.phone == null);
    if (!address && phone === undefined && !branch) return false;
    // The phone is asked for once: other details sent in reply to that question mean "no phone".
    const phoneAsked = Boolean(d.newCustomer.address) && d.newCustomer.phone == null;
    const merged = mergeDraft(d.newCustomer, { address, phone, branch });
    await setNewCustomer(w, d, phoneAsked && merged.phone == null ? { ...merged, phone: "" } : merged);
    return true;
  }
  if (d.editing && d.customer) {
    const update = await extractInfo(w, text, d.customer);
    if (!hasAnyField(update)) return false;
    await editCustomer(w, d, update);
    return true;
  }
  if (!d.customer && d.items.length > 0) {
    const o = parseStaffOrder(text, (await w.deps.products()) ?? []);
    if (o.names.length === 0 || o.items.length > 0) return false;
    await setCustomerByName(w, d, o.names[0], { address: o.address, phone: o.phone });
    return true;
  }
  return false;
}

// ---- Entry points ----

async function guarded(fn: () => Promise<PushMessage[] | null>): Promise<PushMessage[] | null> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CommandError) return chunkText(err.message);
    console.error("STAFF_ERROR", { code: err instanceof Error ? err.constructor.name : "UNKNOWN" });
    return [STAFF_REPLY.unavailable];
  }
}

/** "ลงทะเบียนพนักงาน <code>" from anyone; null = not a registration message. */
export function handleStaffRegistration(userId: string, text: string, deps: StaffDeps): Promise<PushMessage[] | null> {
  return guarded(async () => {
    const r = await handleRegistration(userId, text, deps);
    return r === null ? null : [r];
  });
}

/** A 1:1 text from a staff member. null = general question: answer normally (the draft is kept). */
export function handleStaffText(userId: string, rawText: string, deps: StaffDeps): Promise<PushMessage[] | null> {
  return guarded(async () => {
    const text = toArabicDigits(rawText.trim());
    if (UNREGISTER_RE.test(text)) {
      await deps.store.removeStaff(userId);
      await deps.store.claimDraft(userId);
      return [STAFF_REPLY.unregistered];
    }
    if (LIST_RE.test(text)) {
      const entries = Object.values(await deps.store.loadBook()).sort((a, b) => a.companyName.localeCompare(b.companyName, "th"));
      if (entries.length === 0) return ["ยังไม่มีลูกค้าในสมุดรายชื่อค่ะ"];
      return chunkText([`รายชื่อลูกค้า ${entries.length} ราย`, ...entries.map((e, i) => `${i + 1}. ${companyLine(e)}`)].join("\n"));
    }

    const w = new Work(await deps.store.loadDraft(userId), deps);
    let message = text;
    let { commands, rest } = splitStaffMessage(message);

    // Right after the "no issuer" warning, choosing the issuer continues with that message.
    const retry = w.draft?.retry;
    if (w.draft && retry) {
      delete w.draft.retry;
      const issuer = commands.find((c) => c.name === "บริษัท");
      const onlyIssuer = issuer && !rest && commands.every((c) => c.name === "บริษัท" || c.name === "อนุมัติ");
      if (onlyIssuer && parseIssuer(issuer.args) && w.now.getTime() - Date.parse(retry.at) <= RETRY_WINDOW_MS) {
        message = `${retry.text}\n${commands.filter((c) => c.name === "บริษัท").map((c) => c.text).join("\n")}`;
        ({ commands, rest } = splitStaffMessage(message));
      }
      await deps.store.saveDraft(userId, w.draft); // the warning counts for one message only
    }

    // Without a draft (or an order in the same message) "วู่จิน" is an ordinary question.
    if (!w.draft && commands.length > 0 && commands.every((c) => c.shortIssuer)) {
      const isOrder = rest !== "" && parseStaffOrder(rest, (await deps.products()) ?? []).isOrder;
      if (!isOrder) return null;
    }
    if (commands.length > 0) {
      const before = w.draft ? structuredClone(w.draft) : null;
      try {
        return await runCommands(userId, w, commands, rest);
      } catch (err) {
        if (err instanceof CommandError && err.noIssuer) {
          const d = before ?? new Work(null, deps).start();
          await deps.store.saveDraft(userId, { ...d, retry: { text: message, at: w.now.toISOString() } });
        }
        throw err;
      }
    }
    if (isEditCustomer(text)) return runCommands(userId, w, [{ name: "แก้ลูกค้า", args: "", text }], "");
    if (isQuoteTrigger(text)) return show(w, true); // staff never send requests to the admin group

    const finish = async (): Promise<PushMessage[]> => {
      const reply = await show(w);
      await w.commit(userId);
      return reply;
    };
    // Numbers / ทิ้ง / เก็บ / customer details answer the open question; an order is an order even then.
    const products = await deps.products();
    const order = parseStaffOrder(text, products ?? []);
    if (!order.isOrder && (await answer(w, text))) return finish();
    if (!order.isOrder) return null;
    await applyOrder(w, toNewOrder(w, await readOrder(w, text), false), false);
    return finish();
  });
}

/** Items Gemini read from a message the rules did not recognise as an order. */
export function addStaffItems(userId: string, rawText: string, items: OrderItem[], deps: StaffDeps): Promise<PushMessage[] | null> {
  return guarded(async () => {
    const text = toArabicDigits(rawText.trim());
    const w = new Work(await deps.store.loadDraft(userId), deps);
    const o = parseStaffOrder(text, (await deps.products()) ?? []);
    const staffItems = items.filter((i) => i.query?.trim()).map((i) => ({ query: i.query, quantity: i.quantity ?? o.each ?? null }));
    const name = text.includes("\n") ? o.names[o.names.length - 1] : undefined; // usually the last line
    await applyOrder(w, { items: staffItems, name, info: { address: o.address, phone: o.phone } }, false);
    const d = w.draft;
    if (d && d.items.length + d.pending.length === 0 && !d.customer && !d.choose && !d.newCustomer) return chunkText(w.notes.join("\n") || STAFF_REPLY.noDraft);
    const reply = await show(w);
    await w.commit(userId);
    return reply;
  });
}

/** The open draft, for "ตะกร้ามีอะไรบ้าง" style questions. */
export function showStaffDraft(userId: string, deps: StaffDeps): Promise<PushMessage[] | null> {
  return guarded(async () => show(new Work(await deps.store.loadDraft(userId), deps), true));
}

/**
 * Instead of the "hand over to staff" reply while a staff member has an open draft: say the message
 * was not understood and repeat the open question (or the draft with its commands). null = no draft.
 */
export function staffNotUnderstood(userId: string, deps: StaffDeps): Promise<PushMessage[] | null> {
  return guarded(async () => {
    const draft = await deps.store.loadDraft(userId);
    if (!draft) return null;
    const w = new Work(draft, deps);
    w.notes.push(`ยังไม่เข้าใจข้อความนี้ค่ะ ร่างใบเสนอราคายังอยู่ ไม่ได้เปลี่ยนอะไร\n${STAFF_REPLY.useCommands}`);
    return show(w);
  });
}
