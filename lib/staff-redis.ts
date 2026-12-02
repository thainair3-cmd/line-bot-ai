// Redis storage and Gemini helpers for staff mode. Keys and values are never logged.
import type { Redis } from "@upstash/redis";
import { redisAdminStore } from "./admin-redis";
import { askCustomerInfo, askGeminiChat } from "./gemini";
import { getProducts } from "./products";
import { createQuotePdf } from "./quote-store";
import { redisOp } from "./redis";
import type { Book, BookEntry } from "./customer-book";
import type { StaffDeps, StaffDraft, StaffStore } from "./staff";

const STAFF_SET = "staff:users";
const BOOK_HASH = "customerbook"; // hash: normalised company name -> entry (no expiry, shared by all staff)
const draftKey = (userId: string) => `staff:draft:${userId}`;
const attemptsKey = (userId: string) => `staff:attempts:${userId}`;
const DRAFT_TTL_SECONDS = 3 * 24 * 60 * 60;
const MAX_ATTEMPTS_PER_HOUR = 10;

/** Redis call that must succeed: a failed read must never look like "no draft" or "empty book". */
async function must<T>(op: string, fn: (r: Redis) => Promise<T>): Promise<T> {
  const ok = await redisOp(op, async (r) => ({ value: await fn(r) }));
  if (!ok) throw new Error(`Redis unavailable (${op})`);
  return ok.value;
}

const store: StaffStore = {
  async isStaff(userId) {
    return (await redisOp("isStaff", (r) => r.sismember(STAFF_SET, userId))) === 1;
  },
  async addStaff(userId) {
    await must("addStaff", (r) => r.sadd(STAFF_SET, userId));
  },
  async removeStaff(userId) {
    await must("removeStaff", (r) => r.srem(STAFF_SET, userId));
  },
  async allowAttempt(userId) {
    const n = await must("staffAttempt", async (r) => {
      const count = await r.incr(attemptsKey(userId));
      if (count === 1) await r.expire(attemptsKey(userId), 3600);
      return count;
    });
    return n <= MAX_ATTEMPTS_PER_HOUR;
  },
  loadDraft: (userId) => must("loadStaffDraft", (r) => r.get<StaffDraft>(draftKey(userId))),
  async saveDraft(userId, draft) {
    await must("saveStaffDraft", (r) => r.set(draftKey(userId), draft, { ex: DRAFT_TTL_SECONDS }));
  },
  async claimDraft(userId) {
    return (await must("claimStaffDraft", (r) => r.del(draftKey(userId)))) === 1;
  },
  async loadBook() {
    return (await must("loadBook", (r) => r.hgetall<Book>(BOOK_HASH))) ?? {};
  },
  async saveBookEntry(key: string, entry: BookEntry, oldKey?: string) {
    await must("saveBook", (r) => {
      const tx = r.multi().hset(BOOK_HASH, { [key]: entry });
      return (oldKey ? tx.hdel(BOOK_HASH, oldKey) : tx).exec();
    });
  },
};

export const isStaff = store.isStaff;

export function staffDeps(budgetMs: () => number): StaffDeps {
  return {
    store,
    quotes: redisAdminStore,
    products: getProducts,
    extract: (text, current) => askCustomerInfo(text, current, budgetMs()),
    async readOrder(text) {
      const a = await askGeminiChat("(ไม่มีข้อมูล)", "", "", text, budgetMs());
      return a && (a.action === "add" || a.action === "set") ? a.items : null;
    },
    createPdf: createQuotePdf,
    setupCode: process.env.ADMIN_SETUP_CODE,
  };
}
