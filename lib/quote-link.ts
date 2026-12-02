// Secret links to quote PDFs. Storage is injected, so tests run without Redis / Blob.
// Tokens are never logged, and only their hash is stored.
import { createHash, randomBytes } from "node:crypto";

export const QUOTE_LINK_TTL_SECONDS = 30 * 24 * 60 * 60;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
export const newToken = () => randomBytes(32).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export type QuoteLinkStore = {
  /** Quote number of a token hash, or null if unknown/expired. Throws if storage is down. */
  getQuoteNo(tokenHash: string): Promise<string | null>;
  /** Current PDF of a quote, or null if there is none. */
  openPdf(quoteNo: string): Promise<ReadableStream<Uint8Array> | Uint8Array | null>;
};

const HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
};

function page(status: number, message: string): Response {
  const html = `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ใบเสนอราคา</title></head><body style="font-family:sans-serif;text-align:center;padding:20vh 24px 0;color:#222;background:#fff"><p>${message}</p></body></html>`;
  return new Response(html, { status, headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" } });
}

export async function serveQuotePdf(token: string, store: QuoteLinkStore): Promise<Response> {
  try {
    const quoteNo = TOKEN_RE.test(token) ? await store.getQuoteNo(hashToken(token)) : null;
    if (!quoteNo) return page(404, "ลิงก์ใบเสนอราคานี้ไม่ถูกต้องหรือหมดอายุแล้วค่ะ กรุณาติดต่อแอดมินเพื่อขอลิงก์ใหม่นะคะ");
    const pdf = await store.openPdf(quoteNo);
    if (!pdf) throw new Error("PDF missing");
    console.log("QUOTE_PDF_VIEWED", { quoteNo });
    return new Response(pdf as BodyInit, {
      headers: {
        ...HEADERS,
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${quoteNo}.pdf"`,
      },
    });
  } catch {
    return page(503, "ขออภัยค่ะ เปิดใบเสนอราคาไม่ได้ชั่วคราว กรุณาลองใหม่อีกครั้งนะคะ");
  }
}
