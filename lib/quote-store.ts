// Stores quote PDFs in a private Vercel Blob store and creates 30-day secret links (Redis).
import { del, get, put } from "@vercel/blob";
import { redisOp } from "./redis";
import { QUOTE_LINK_TTL_SECONDS, hashToken, newToken, type QuoteLinkStore } from "./quote-link";
import type { ApprovedQuote } from "./admin";

const pdfKey = (quoteNo: string) => `quote:pdf:${quoteNo}`; // -> Blob pathname of the current PDF
const tokenKey = (hash: string) => `quote:token:${hash}`; // -> quoteNo (expires)

const BLOB_UPLOAD_TIMEOUT_MS = 8_000;
const BLOB_READ_TIMEOUT_MS = 15_000;

/** Error whose message is a safe, fixed code (logged as QUOTE_PDF_FAILED.code). */
class PdfError extends Error {}

async function step<T>(code: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PdfError) throw err;
    // Class name only (e.g. BlobAccessError): messages could contain URLs or data.
    const name = err instanceof Error ? err.constructor.name : "";
    throw new PdfError(name && name !== "Error" ? `${code}:${name}` : code);
  }
}

/** Distinguishes "no value" from "Redis failed" (redisOp returns null for both). */
async function readKey(op: string, key: string): Promise<string | null> {
  const r = await redisOp(op, async (redis) => ({ value: await redis.get<string>(key) }));
  if (!r) throw new Error("REDIS");
  return r.value;
}

function baseUrl(): string {
  const explicit = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL;
  if (!host) throw new PdfError("NO_BASE_URL");
  return `https://${host}`;
}

async function newLink(quoteNo: string): Promise<string> {
  const base = baseUrl();
  const token = newToken();
  const ok = await redisOp("saveQuoteToken", (r) => r.set(tokenKey(hashToken(token)), quoteNo, { ex: QUOTE_LINK_TTL_SECONDS }));
  if (!ok) throw new PdfError("REDIS");
  return `${base}/api/quote/${token}`;
}

/** Creates (or recreates) the PDF and returns a new link, or null on failure (already logged). */
export async function createQuotePdf(q: ApprovedQuote): Promise<string | null> {
  const started = Date.now();
  try {
    baseUrl(); // fail before uploading anything
    const { pdf, pages } = await step("RENDER", async () => {
      const { renderQuotePdf } = await import("./quote-pdf"); // loaded only when needed
      return renderQuotePdf(q);
    });
    const previous = await step("REDIS", () => readKey("getQuotePdf", pdfKey(q.quoteNo)));
    const blob = await step("BLOB_UPLOAD", () =>
      put(`quotes/${q.quoteNo}.pdf`, pdf, {
        access: "private",
        addRandomSuffix: true,
        contentType: "application/pdf",
        abortSignal: AbortSignal.timeout(BLOB_UPLOAD_TIMEOUT_MS),
      }),
    );
    // Existing links follow this pointer, so they show the newest PDF.
    if (!(await redisOp("saveQuotePdf", (r) => r.set(pdfKey(q.quoteNo), blob.pathname)))) throw new PdfError("REDIS");
    const url = await newLink(q.quoteNo);
    if (previous && previous !== blob.pathname) {
      await del(previous, { abortSignal: AbortSignal.timeout(2_000) }).catch(() => {}); // leftover file is harmless
    }
    console.log("QUOTE_PDF_CREATED", { quoteNo: q.quoteNo, pages, bytes: pdf.length, ms: Date.now() - started });
    return url;
  } catch (err) {
    console.error("QUOTE_PDF_FAILED", { quoteNo: q.quoteNo, code: err instanceof PdfError ? err.message : "UNKNOWN" });
    return null;
  }
}

/** New link to the existing PDF; creates the PDF if there is none yet. */
export async function getQuoteLink(q: ApprovedQuote): Promise<string | null> {
  try {
    if (await step("REDIS", () => readKey("getQuotePdf", pdfKey(q.quoteNo)))) return await newLink(q.quoteNo);
  } catch (err) {
    console.error("QUOTE_PDF_FAILED", { quoteNo: q.quoteNo, code: err instanceof PdfError ? err.message : "UNKNOWN" });
    return null;
  }
  return createQuotePdf(q);
}

export const quoteLinkStore: QuoteLinkStore = {
  getQuoteNo: (hash) => readKey("getQuoteToken", tokenKey(hash)),
  async openPdf(quoteNo) {
    const pathname = await readKey("getQuotePdf", pdfKey(quoteNo));
    if (!pathname) return null;
    try {
      const r = await get(pathname, { access: "private", abortSignal: AbortSignal.timeout(BLOB_READ_TIMEOUT_MS) });
      if (!r?.stream) throw new PdfError("BLOB_NOT_FOUND");
      return new Uint8Array(await new Response(r.stream as ReadableStream<Uint8Array>).arrayBuffer());
    } catch (err) {
      const name = err instanceof PdfError ? err.message : err instanceof Error ? err.constructor.name : "UNKNOWN";
      console.error("QUOTE_PDF_FAILED", { quoteNo, code: `READ:${name}` });
      throw new PdfError("BLOB_READ");
    }
  },
};
