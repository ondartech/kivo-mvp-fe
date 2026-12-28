import { getBffRouteRuntime } from "@/lib/server/bff/route-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  try {
    return await getBffRouteRuntime().proxy.csrf(request);
  } catch {
    return new Response(null, {
      status: 503,
      headers: {
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
}
