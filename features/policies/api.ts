"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { fetchWithAuth } from "@/lib/api-client";
import { env } from "@/lib/env";
import { isUuid } from "@/lib/experience/ask-runtime";

export type DiscountAuthorityRule = {
  rule_id: string;
  priority: number;
  active: boolean;
  subject_type: "USER" | "ROLE";
  subject_user_id?: string | null;
  subject_role?: string | null;
  branch_id?: string | null;
  customer_party_id?: string | null;
  customer_segment_id?: string | null;
  item_id?: string | null;
  variant_id?: string | null;
  offer_id?: string | null;
  sales_channel?: string | null;
  maximum_discount_percent: string;
  maximum_discount_amount?: string | null;
  currency?: string | null;
  effect: "ALLOW_WITHIN_LIMITS" | "DENY";
  effective_from?: string | null;
  effective_to?: string | null;
};

export type DiscountAuthorityConfiguration = {
  enabled: boolean;
  unmatched_action: "REQUIRE_APPROVAL" | "DENY";
  rules: DiscountAuthorityRule[];
};

export type PolicyConfiguration = {
  id: string;
  policy_key: string;
  scope_type: string;
  scope_id: string | null;
  status: "DRAFT" | "ACTIVE" | "SUPERSEDED" | "RETIRED";
  version: number;
  configuration_json: DiscountAuthorityConfiguration;
  configuration_hash: string;
  effective_from: string | null;
  effective_to: string | null;
  reason: string;
  created_at: string;
  activated_at: string | null;
};

export type PolicyChangeSet = {
  id: string;
  policy_key: string;
  title: string;
  reason: string;
  status: "DRAFT" | "ABANDONED";
  version: number;
  candidate_configuration_id: string;
  candidate_configuration_hash: string;
  base_configuration_id: string | null;
  base_configuration_hash: string | null;
};

export type DiscountAuthoritySimulationScenario = {
  scenario_id: string;
  label: string;
  actor_user_id: string;
  actor_roles?: string[];
  branch_id?: string | null;
  customer_party_id?: string | null;
  customer_segment_ids?: string[];
  item_id?: string | null;
  variant_id?: string | null;
  offer_id?: string | null;
  sales_channel?: string | null;
  discount_percent: string;
  discount_amount: string;
  currency: string;
  effective_at: string;
};

export type DiscountAuthoritySimulation = {
  change_set_id: string;
  change_set_version: number;
  candidate_configuration_id: string;
  candidate_configuration_hash: string;
  policy_key: "COMMERCIAL.DISCOUNT_AUTHORITY";
  hypothetical: true;
  results: Array<{
    scenario_id: string;
    label: string;
    outcome: "AUTHORIZED" | "REQUIRE_APPROVAL" | "DENIED";
    rule_id: string | null;
    reason: string;
    maximum_discount_percent: string | null;
    maximum_discount_amount: string | null;
    currency: string | null;
  }>;
};

export type PolicyValidation = {
  id: string;
  status: "VALID" | "INVALID" | "STALE_BASE";
  diagnostics: Array<{
    severity: "ERROR" | "WARNING" | "INFO";
    code: string;
    message: string;
    path: string | null;
  }>;
  result_hash: string;
};

function baseUrl(orgId: string) {
  return `${env.NEXT_PUBLIC_API_URL.replace(/\/$/, "")}/api/v1/organizations/${orgId}`;
}

async function handleRes<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const error = body?.error ?? body;
    throw Object.assign(new Error(error?.message ?? `Request failed ${res.status}`), {
      status: res.status,
      code: error?.code,
      details: error?.details,
    });
  }
  return res.json() as Promise<T>;
}

export function useDiscountAuthorityConfigurations(orgId: string) {
  const params = new URLSearchParams({
    policy_key: "COMMERCIAL.DISCOUNT_AUTHORITY",
    scope_type: "ORGANIZATION",
  });
  return useQuery<{ data: PolicyConfiguration[] }>({
    queryKey: ["discount-authority-configurations", orgId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/configurations?${params.toString()}`,
        { method: "GET" },
      );
      return handleRes<{ data: PolicyConfiguration[] }>(res);
    },
    enabled: isUuid(orgId),
  });
}

export function useDiscountAuthorityChangeSets(orgId: string) {
  const params = new URLSearchParams({ status: "DRAFT" });
  return useQuery<{ data: PolicyChangeSet[] }>({
    queryKey: ["discount-authority-change-sets", orgId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets?${params.toString()}`,
        { method: "GET" },
      );
      return handleRes<{ data: PolicyChangeSet[] }>(res);
    },
    enabled: isUuid(orgId),
  });
}

export function useCreateDiscountAuthorityChangeSet(orgId: string) {
  const client = useQueryClient();
  return useMutation<
    PolicyChangeSet,
    Error,
    { title: string; reason: string; configuration: DiscountAuthorityConfiguration }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(`${baseUrl(orgId)}/policies/change-sets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          policy_key: "COMMERCIAL.DISCOUNT_AUTHORITY",
          scope_type: "ORGANIZATION",
          title: input.title,
          reason: input.reason,
          configuration: input.configuration,
        }),
      });
      return handleRes<PolicyChangeSet>(res);
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["discount-authority-configurations", orgId] });
      client.invalidateQueries({ queryKey: ["discount-authority-change-sets", orgId] });
    },
  });
}

export function useEditDiscountAuthorityChangeSet(orgId: string, changeSetId: string) {
  const client = useQueryClient();
  return useMutation<
    PolicyChangeSet,
    Error,
    { expected_version: number; title: string; reason: string; configuration: DiscountAuthorityConfiguration }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      return handleRes<PolicyChangeSet>(res);
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["discount-authority-change-sets", orgId] });
      client.invalidateQueries({ queryKey: ["discount-authority-configurations", orgId] });
    },
  });
}

export function useSimulateDiscountAuthorityChangeSet(orgId: string, changeSetId: string) {
  return useMutation<
    DiscountAuthoritySimulation,
    Error,
    { expected_version: number; scenarios: DiscountAuthoritySimulationScenario[] }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/discount-authority-simulation`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      return handleRes<DiscountAuthoritySimulation>(res);
    },
  });
}

export function useValidateDiscountAuthorityChangeSet(orgId: string, changeSetId: string) {
  return useMutation<PolicyValidation, Error, { expected_version: number }>({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/validate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      return handleRes<PolicyValidation>(res);
    },
  });
}
