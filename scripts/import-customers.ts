// One-off: clear test data in Redis and fill the customer book from the accounting xlsx exports.
//
//   node --env-file=.env.local scripts/import-customers.ts samples/ลูกค้า-วู่จิน.xlsx samples/ลูกค้า-เครื่องเย็น.xlsx
//       dry run: parse, show counts and samples, count the keys that would be deleted
//   ... --apply
//       delete customerbook, quote:*, chat:*, customer:*, staff:draft:* and write the new book
//   ... --book-only [--apply]
//       only write the imported customers over their book entries (nothing deleted; entries
//       staff added that are not in the files stay)
//
// Kept: staff:users, staff:attempts:*, admin:groupId. Customers in both files: newer "แก้ไขล่าสุด"
// gives the details, newer "วันที่ขายล่าสุด" gives the issuer (file name: ลูกค้า-<วู่จิน|เครื่องเย็น>).
import fs from "node:fs";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";
import { Redis } from "@upstash/redis";
import { bookKey, type Book, type BookEntry } from "../lib/customer-book.ts";
import { splitBranch } from "../lib/checkout.ts";
import { COMPANIES, type IssuerKey } from "../lib/companies.ts";

const CLEAR_PATTERNS = ["quote:*", "chat:*", "customer:*", "staff:draft:*"];
const BOOK_HASH = "customerbook";

// ---- xlsx (zip + XML) without dependencies ----

function unzip(buf: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("not a zip file");
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n--) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    files.set(name, method === 8 ? zlib.inflateRawSync(data) : data);
    p += 46 + nameLen + extra;
  }
  return files;
}

const decode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
const textOf = (x: string) => [...x.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1])).join("");

/** First sheet as rows of { column letter: text }. */
function readFirstSheet(path: string): Record<string, string>[] {
  const files = unzip(fs.readFileSync(path));
  const shared = files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const strings = [...shared.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]));
  const xml = files.get("xl/worksheets/sheet1.xml")?.toString("utf8");
  if (!xml) throw new Error(`${path}: no sheet1`);
  return [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) => {
    const row: Record<string, string> = {};
    for (const [, col, attrs, body = ""] of r[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const type = /t="(\w+)"/.exec(attrs)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      const value = type === "s" ? strings[Number(v)] : type === "inlineStr" ? textOf(body) : decode(v ?? "");
      if (value?.trim()) row[col] = value.trim();
    }
    return row;
  });
}

// ---- rows -> book entries ----

const clean = (s = "") => s.replace(/\s+/g, " ").trim();
const excelDate = (serial: string) => new Date(Math.round((Number(serial) - 25569) * 86400000));

const HEADERS = { code: "รหัสลูกค้า", prefix: "คำนำหน้า", name: "ชื่อลูกค้า", phone: "โทรศัพท์ / แฟกซ์", edited: "แก้ไขล่าสุด", lastSale: "วันที่ขายล่าสุด" };

/** "T:(02)611-6731 F:(02)427-6638" -> "(02)611-6731"; a fax-only number is dropped. */
export function cleanPhone(raw = ""): string {
  const s = clean(raw);
  if (/^F\s*[:;]/i.test(s) || /^T\s*[:;]?$/i.test(s)) return "";
  return clean(s.replace(/\s+F\s*[:;].*$/i, "").replace(/^(?:T\/F|Tel|T|0)\s*[:;.]?\s*(?=[(+\d])/i, ""));
}

export function toEntry(r: Record<string, string>, col: Record<keyof typeof HEADERS, string>, defaults: { branch: string }) {
  // Seen in the export: "(สำนักงานใหญ)", "(สำนักงานหญ่)", "(สำนักงานสาขาที่ 1)", "(สาขา:00001)".
  const rawName = clean(r[col.name])
    .replace(/สำนักงาน(?:ใหญ|หญ่)(?!่)/g, "สำนักงานใหญ่")
    .replace(/สำนักงาน\s*(?=สาขา)/g, "")
    .replace(/สาขา(ที่)?\s*[:：]\s*/g, "สาขา$1 ");
  const { name, branch } = splitBranch(rawName);
  if (!name) return null;
  const prefix = clean(r[col.prefix]).replace(/^บริษัท\.$/, "บริษัท").replace(/^หจห\.$/, "หจก.");
  const companyName = prefix && !name.startsWith(prefix) ? `${prefix} ${name}` : name;
  const address = clean([r.D, r.E, r.F, r.G].filter(Boolean).join(" ")).replace(/^\(?สำนักงานใหญ่\)?\s*[:：]?\s*/, "");
  const edited = r[col.edited] ? excelDate(r[col.edited]) : new Date(0);
  const entry: BookEntry = {
    companyName,
    branch: branch ?? defaults.branch,
    address,
    phone: cleanPhone(r[col.phone]),
    updatedAt: edited.toISOString(),
  };
  return entry;
}

/** The issuing company is named in the file name: "ลูกค้า-วู่จิน.xlsx" -> wujin. */
function issuerOf(path: string): IssuerKey {
  const found = Object.values(COMPANIES).filter((c) => c.aliases.test(path.split(/[\\/]/).pop() ?? ""));
  if (found.length !== 1) throw new Error(`${path}: file name must contain exactly one of วู่จิน / เครื่องเย็น`);
  return found[0].key;
}

/**
 * Customers in both files: the newer "แก้ไขล่าสุด" gives the details, the newer
 * "วันที่ขายล่าสุด" gives the issuer (the company that sold to them last).
 */
export function buildBook(paths: string[]) {
  const book: Book = {};
  const lastSale: Record<string, number> = {};
  const stats = { rows: 0, skipped: 0, duplicates: 0, noAddress: 0 };
  for (const path of paths) {
    const issuer = issuerOf(path);
    const [header, ...rows] = readFirstSheet(path);
    const col = Object.fromEntries(
      Object.entries(HEADERS).map(([k, label]) => {
        const c = Object.keys(header).find((c) => header[c] === label);
        if (!c) throw new Error(`${path}: column "${label}" not found`);
        return [k, c];
      }),
    ) as Record<keyof typeof HEADERS, string>;
    if (col.name !== "C") throw new Error(`${path}: unexpected layout (address columns are read as D-G)`);
    for (const r of rows) {
      if (!r[col.code] && !r[col.name]) continue;
      stats.rows++;
      const entry = toEntry(r, col, { branch: "สำนักงานใหญ่" });
      if (!entry) { stats.skipped++; continue; }
      const key = bookKey(entry);
      const old = book[key];
      if (old) stats.duplicates++;
      const sale = Number(r[col.lastSale] ?? 0);
      const saleIssuer = !old || sale >= (lastSale[key] ?? 0) ? issuer : old.issuer;
      lastSale[key] = Math.max(sale, lastSale[key] ?? 0);
      book[key] = { ...(!old || entry.updatedAt >= old.updatedAt ? entry : old), issuer: saleIssuer };
    }
  }
  stats.noAddress = Object.values(book).filter((e) => !e.address).length;
  return { book, stats };
}

// ---- Redis ----

async function scanKeys(redis: Redis, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | number = 0;
  do {
    const [next, batch]: [string, string[]] = await redis.scan(cursor, { match: pattern, count: 500 });
    keys.push(...batch);
    cursor = next;
  } while (String(cursor) !== "0");
  return keys;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const paths = args.filter((a) => !a.startsWith("--"));
  if (paths.length === 0) throw new Error("usage: import-customers.ts <xlsx>... [--apply]");

  const { book, stats } = buildBook(paths);
  const entries = Object.values(book);
  console.log(`rows ${stats.rows}, skipped ${stats.skipped}, duplicates merged ${stats.duplicates}`);
  console.log(`book entries ${entries.length} (no address: ${stats.noAddress}, no phone: ${entries.filter((e) => !e.phone).length})`);
  for (const e of entries.filter((_, i) => i % Math.ceil(entries.length / 6) === 0)) console.log(" ", JSON.stringify(e));

  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) {
    console.log("\nKV_REST_API_URL / KV_REST_API_TOKEN not set: stopping before Redis.");
    return;
  }
  const redis = new Redis({ url, token });
  const bookOnly = args.includes("--book-only");
  const toDelete = bookOnly ? [] : [BOOK_HASH];
  for (const pattern of bookOnly ? [] : CLEAR_PATTERNS) {
    const keys = await scanKeys(redis, pattern);
    console.log(`${pattern}: ${keys.length} keys`);
    toDelete.push(...keys);
  }
  console.log(`customerbook now: ${await redis.hlen(BOOK_HASH)} entries`);
  if (!apply) {
    console.log("\nDry run. Add --apply to delete the keys above and write the new book.");
    return;
  }

  for (let i = 0; i < toDelete.length; i += 500) await redis.del(...toDelete.slice(i, i + 500));
  const pairs = Object.entries(book);
  for (let i = 0; i < pairs.length; i += 200) await redis.hset(BOOK_HASH, Object.fromEntries(pairs.slice(i, i + 200)));
  console.log(`\nDeleted ${toDelete.length} keys. customerbook: ${await redis.hlen(BOOK_HASH)} entries.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
