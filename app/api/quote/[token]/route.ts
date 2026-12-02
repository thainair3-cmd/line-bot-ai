import { serveQuotePdf } from "@/lib/quote-link";
import { quoteLinkStore } from "@/lib/quote-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(_req: Request, { params }: { params: { token: string } }): Promise<Response> {
  return serveQuotePdf(params.token, quoteLinkStore);
}
