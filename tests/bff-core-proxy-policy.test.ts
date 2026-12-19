import { describe, expect, it } from "vitest";

import {
  coreProxyPolicySummary,
  resolveCoreProxyOperation,
} from "@/lib/server/bff/core-proxy-policy";

describe("BFF Core proxy OpenAPI route policy", () => {
  it("derives a broad but explicit BearerAuth operation set from generated OpenAPI", () => {
    const summary = coreProxyPolicySummary();

    expect(summary.operationCount).toBe(804);
    expect(summary.sourceBlobSha).toBe("07283ffdc1ed007902a6d44bc825c491d57f4b5e");
    expect(summary.excludedPrefixes).toContain("/api/v1/auth/");
    expect(summary.excludedPrefixes).toContain("/api/v1/bff/");
  });

  it("allows a declared Bearer-authenticated organisation operation", () => {
    expect(
      resolveCoreProxyOperation("GET", [
        "organizations",
        "org-public-id",
        "memberships",
      ]),
    ).toMatchObject({
      method: "GET",
      corePath: "/api/v1/organizations/org-public-id/memberships",
    });
  });

  it("allows only the authenticated self-profile routes within the auth namespace", () => {
    expect(resolveCoreProxyOperation("GET", ["auth", "me"])).not.toBeNull();
    expect(resolveCoreProxyOperation("PATCH", ["auth", "me"])).not.toBeNull();
    expect(resolveCoreProxyOperation("GET", ["auth", "methods"])).not.toBeNull();
    expect(resolveCoreProxyOperation("GET", ["auth", "google", "start"])).toBeNull();
    expect(resolveCoreProxyOperation("POST", ["bff", "sessions"])).toBeNull();
    expect(resolveCoreProxyOperation("GET", ["control", "v1", "context"])).toBeNull();
  });

  it("rejects API-key-only operations even when the path is in the API", () => {
    expect(
      resolveCoreProxyOperation("GET", [
        "organizations",
        "org-public-id",
        "customers",
      ]),
    ).toBeNull();
  });

  it("rejects unknown routes, unsupported methods and unsafe path segments", () => {
    expect(
      resolveCoreProxyOperation("GET", ["organizations", "org-public-id", "not-a-route"]),
    ).toBeNull();
    expect(
      resolveCoreProxyOperation("OPTIONS", ["organizations", "org-public-id", "memberships"]),
    ).toBeNull();
    expect(
      resolveCoreProxyOperation("GET", ["organizations", "..", "memberships"]),
    ).toBeNull();
    expect(
      resolveCoreProxyOperation("GET", ["organizations", "org%2Fid", "memberships"]),
    ).toBeNull();
  });
});
