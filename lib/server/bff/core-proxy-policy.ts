import openApi from "@/generated/openapi.json";

export type CoreProxyMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

type OpenApiOperation = {
  tags?: string[];
  security?: Array<Record<string, unknown>>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, unknown>;
  };
};

type CoreRoutePolicy = {
  method: CoreProxyMethod;
  template: string;
  segments: string[];
  bodyRequired: boolean;
  contentTypes: ReadonlySet<string>;
};

const OPENAPI_SOURCE_BLOB_SHA = "07283ffdc1ed007902a6d44bc825c491d57f4b5e";
const METHODS = new Set<CoreProxyMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const EXCLUDED_PREFIXES = [
  "/api/v1/bff/",
  "/control/",
];
const AUTH_PROFILE_PROXY_PATHS = new Set([
  "/api/v1/auth/me",
  "/api/v1/auth/methods",
]);
const AUTH_ACCOUNT_MANAGEMENT_PROXY_PATHS = new Set([
  "/api/v1/auth/google/link",
  "/api/v1/auth/google/unlink",
  "/api/v1/auth/microsoft/link/start",
  "/api/v1/auth/microsoft/link",
  "/api/v1/auth/microsoft/unlink",
]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function hasExactBearerSecurity(operation: OpenApiOperation): boolean {
  const security = operation.security ?? [];
  return (
    security.length === 1 &&
    Object.keys(security[0]).length === 1 &&
    Object.prototype.hasOwnProperty.call(security[0], "BearerAuth")
  );
}

function excludedPath(path: string): boolean {
  return (
    !path.startsWith("/api/v1/") ||
    path === "/api/v1/auth" ||
    (path.startsWith("/api/v1/auth/") &&
      !AUTH_PROFILE_PROXY_PATHS.has(path) &&
      !AUTH_ACCOUNT_MANAGEMENT_PROXY_PATHS.has(path)) ||
    path === "/api/v1/bff" ||
    EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}

function buildPolicies(): CoreRoutePolicy[] {
  const paths = (openApi as { paths?: Record<string, Record<string, OpenApiOperation>> }).paths ?? {};
  const policies: CoreRoutePolicy[] = [];

  for (const [template, operations] of Object.entries(paths)) {
    if (excludedPath(template)) continue;
    const segments = template.split("/").filter(Boolean).slice(2);
    if (!segments.length) continue;

    for (const [methodValue, operation] of Object.entries(operations)) {
      const method = methodValue.toUpperCase() as CoreProxyMethod;
      if (
        !METHODS.has(method) ||
        !hasExactBearerSecurity(operation) ||
        operation.tags?.some((tag) => tag === "control-plane-internal" || tag === "staff")
      ) continue;

      const contentTypes = new Set(
        Object.keys(operation.requestBody?.content ?? {}).map((value) =>
          value.toLowerCase(),
        ),
      );
      policies.push({
        method,
        template,
        segments,
        bodyRequired: operation.requestBody?.required === true,
        contentTypes,
      });
    }
  }

  return policies;
}

const POLICIES = buildPolicies();

function validParameterSegment(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("%") &&
    !CONTROL_CHARACTERS.test(value)
  );
}

function matchesTemplate(policy: CoreRoutePolicy, pathSegments: readonly string[]): boolean {
  if (policy.segments.length !== pathSegments.length) return false;

  return policy.segments.every((templateSegment, index) => {
    const value = pathSegments[index];
    if (!validParameterSegment(value)) return false;
    if (templateSegment.startsWith("{") && templateSegment.endsWith("}")) {
      return true;
    }
    return templateSegment === value;
  });
}

export type CoreProxyOperation = {
  method: CoreProxyMethod;
  corePath: string;
  bodyRequired: boolean;
  contentTypes: ReadonlySet<string>;
};

/**
 * Only OpenAPI operations explicitly protected by the single BearerAuth scheme
 * are eligible. The auth namespace is excluded except for self-profile, authentication-method
 * reads and explicitly BearerAuth-protected account-link management operations.
 * OAuth, refresh and logout stay outside the generic proxy. Control Plane and internal BFF routes are always excluded.
 */
export function resolveCoreProxyOperation(
  methodValue: string,
  pathSegments: readonly string[],
): CoreProxyOperation | null {
  const method = methodValue.toUpperCase() as CoreProxyMethod;
  if (
    !METHODS.has(method) ||
    !Array.isArray(pathSegments) ||
    !pathSegments.length ||
    pathSegments.length > 32
  ) {
    return null;
  }

  const policy = POLICIES.find(
    (candidate) => candidate.method === method && matchesTemplate(candidate, pathSegments),
  );
  if (!policy) return null;

  let encodedSegments: string[];
  try {
    encodedSegments = pathSegments.map((segment) => encodeURIComponent(segment));
  } catch {
    return null;
  }

  return {
    method,
    corePath: "/api/v1/" + encodedSegments.join("/"),
    bodyRequired: policy.bodyRequired,
    contentTypes: policy.contentTypes,
  };
}

export function coreProxyPolicySummary(): {
  operationCount: number;
  sourceBlobSha: string;
  excludedPrefixes: readonly string[];
} {
  return {
    operationCount: POLICIES.length,
    sourceBlobSha: OPENAPI_SOURCE_BLOB_SHA,
    excludedPrefixes: EXCLUDED_PREFIXES,
  };
}
