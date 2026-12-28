import { getBffRouteRuntime } from "@/lib/server/bff/route-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ provider: string }> };

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  try {
    const { provider } = await context.params;
    return await getBffRouteRuntime().oauth.callback(request, provider);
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
