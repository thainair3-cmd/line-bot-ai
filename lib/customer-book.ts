// Customer address book shared by all staff. Pure: storage lives in staff-redis.ts.
import type { Customer } from "./checkout.ts";
import type { IssuerKey } from "./companies.ts";

/** issuer: the company that last issued to this customer; picked automatically on a new draft. */
export type BookEntry = Customer & { updatedAt: string; issuer?: IssuerKey };
export type Book = Record<string, BookEntry>; // bookKey -> entry

const COMPANY_WORDS_RE =
  /บริษัท|บจก\.?|บมจ\.?|หจก\.?|ห้างหุ้นส่วน|จำกัด|\(?มหาชน\)?|company|limited|co\.,?\s*ltd\.?|\bltd\.?|^\s*ร้าน/g;

const compact = (s: string) => s.replace(/[^\p{L}\p{M}\p{N}]/gu, "");

/** "บริษัท ดุสิต ไฮท์ จำกัด" and "บจก.ดุสิตไฮท์" -> "ดุสิตไฮท์" */
export function normalizeCompany(name: string): string {
  const s = name.normalize("NFC").toLowerCase();
  return compact(s.replace(COMPANY_WORDS_RE, " ")) || compact(s);
}

const isHeadOffice = (branch: string) => !branch || /สำนักงานใหญ่|สนญ|head\s*office/i.test(branch);
const normalizeBranch = (branch: string) => (isHeadOffice(branch) ? "" : compact(branch.toLowerCase().replace(/สาขา(?:ที่)?/g, "")));

/** One entry per company; a company's branches have different addresses, so each gets its own. */
export function bookKey(c: Pick<Customer, "companyName" | "branch">): string {
  const branch = normalizeBranch(c.branch);
  return normalizeCompany(c.companyName) + (branch ? `|${branch}` : "");
}

/** Edits needed to turn `query` into some part of `text` (substring edit distance). */
function partialDistance(query: string, text: string): number {
  let prev = new Array<number>(text.length + 1).fill(0);
  for (let i = 1; i <= query.length; i++) {
    const cur = [i];
    for (let j = 1; j <= text.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (query[i - 1] === text[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.min(...prev);
}

export type BookSearch = {
  keys: string[];
  /** true = exact or incomplete name; false = only similar (typo), so the staff must confirm. */
  sure: boolean;
};

/** Exact names first, then names containing the query, then similar spellings. */
export function searchBook(companyName: string, branch: string, book: Book): BookSearch {
  const q = normalizeCompany(companyName);
  if (!q) return { keys: [], sure: true };
  const wanted = normalizeBranch(branch);
  const entries = Object.entries(book)
    .filter(([, e]) => !branch || normalizeBranch(e.branch) === wanted)
    .map(([key, e]) => ({ key, name: normalizeCompany(e.companyName) }));
  const pick = (test: (name: string) => boolean) => entries.filter((e) => test(e.name)).map((e) => e.key);

  const exact = pick((n) => n === q);
  if (exact.length) return { keys: exact, sure: true };
  if (q.length >= 2) {
    const part = pick((n) => n.includes(q));
    if (part.length) return { keys: part, sure: true };
  }
  if (q.length < 4) return { keys: [], sure: false };
  const maxEdits = Math.max(1, Math.floor(q.length / 5));
  const similar = entries
    .map((e) => ({ key: e.key, d: e.name.length >= 4 && q.includes(e.name) ? 0 : partialDistance(q, e.name) }))
    .filter((e) => e.d <= maxEdits)
    .sort((a, b) => a.d - b.d);
  return { keys: similar.map((e) => e.key), sure: false };
}
