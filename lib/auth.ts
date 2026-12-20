import "server-only";

import { cookies } from "next/headers";
import { redirect, notFound } from "next/navigation";

import { getBffRouteRuntime } from "@/lib/server/bff/route-runtime";
import { BFF_SESSION_COOKIE_NAME } from "@/lib/server/bff/session-contract";

export type AuthenticatedUser = {
  id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
};

export type AuthenticatedMembership = {
  organization_id: string;
  role: string;
  status: string;
};

export type AuthenticatedSession = {
  user: AuthenticatedUser;
  memberships: AuthenticatedMembership[];
};

function parseSession(value: unknown): AuthenticatedSession | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  const user = payload.user;
  const memberships = payload.memberships;
  if (
    !user || typeof user !== "object" || Array.isArray(user) ||
    !Array.isArray(memberships) || memberships.length > 256
  ) return null;
  const identity = user as Record<string, unknown>;
  if (
    typeof identity.id !== "string" || identity.id.length < 1 || identity.id.length > 128 ||
    typeof identity.email !== "string" || identity.email.length < 3 || identity.email.length > 320 ||
    !(identity.first_name === null || typeof identity.first_name === "string") ||
    !(identity.last_name === null || typeof identity.last_name === "string")
  ) return null;
  const parsedMemberships: AuthenticatedMembership[] = [];
  for (const value of memberships) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (
      typeof item.organization_id !== "string" || item.organization_id.length < 1 ||
      item.organization_id.length > 128 ||
      typeof item.role !== "string" || item.role.length < 1 || item.role.length > 64 ||
      typeof item.status !== "string" || item.status.length < 1 || item.status.length > 32
    ) return null;
    parsedMemberships.push({
      organization_id: item.organization_id,
      role: item.role,
      status: item.status,
    });
  }
  return {
    user: {
      id: identity.id,
      email: identity.email,
      first_name: identity.first_name as string | null,
      last_name: identity.last_name as string | null,
    },
    memberships: parsedMemberships,
  };
}

/**
 * Resolve the authenticated principal through the server-only BFF/Core
 * boundary. The browser session handle is forwarded only to the local proxy;
 * Core credentials are read from the encrypted BFF session store.
 */
export async function getSession(): Promise<AuthenticatedSession | null> {
  const cookieStore = await cookies();
  const handle = cookieStore.get(BFF_SESSION_COOKIE_NAME)?.value;
  if (!handle) return null;

  const runtime = getBffRouteRuntime();
  const request = new Request(
    "https://ondar.invalid/api/bff/core/auth/me",
    {
      method: "GET",
      headers: {
        Cookie: `${BFF_SESSION_COOKIE_NAME}=${handle}`,
        "Sec-Fetch-Site": "same-origin",
      },
    },
  );
  const response = await runtime.proxy.handle(request, ["auth", "me"]);
  if (response.status === 401) return null;
  if (!response.ok) {
    throw new Error("Authentication service is temporarily unavailable");
  }
  const session = parseSession(await response.json());
  if (!session) throw new Error("Authentication response is invalid");
  return session;
}

export async function requireOrgMembership(orgId: string) {
  const session = await getSession();
  if (!session) redirect("/login");
  const membership = session.memberships.find(
    (item) => item.organization_id === orgId && item.status === "ACTIVE",
  );
  if (!membership) notFound();
  return { organizationId: orgId, role: membership.role };
}
