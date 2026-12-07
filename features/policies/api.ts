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

export type PolicySimulation = {
  id: string;
  status: "COMPLETED" | "PARTIAL" | "FAILED";
  result_hash: string;
};

export type PolicyAssessment = {
  id: string;
  assessment_type: "IMPACT" | "CONFLICT";
  status: "COMPLETED" | "REVIEW_REQUIRED" | "BLOCKED";
  result_hash: string;
  result: Record<string, unknown>;
};

export type PolicyReviewAssignment = {
  id: string;
  assigned_reviewer_user_id: string;
  effective_from: string;
  change_set_version: number;
};

export type PolicyReview = {
  id: string;
  decision: string;
  required_approvals: number;
  evidence_hash: string;
};

export type PolicyGovernanceStatus = {
  review: PolicyReview;
  votes: Array<{ id: string; vote: "APPROVE" | "REJECT"; approver_user_id: string; rationale: string }>;
  approval_status: "RETURNED" | "REVIEW_REJECTED" | "PENDING" | "APPROVED" | "PROMOTED" | "REJECTED" | "STALE";
  approvals_received: number;
  approvals_required: number;
};

export type PolicyPromotionStatus = {
  promotion: {
    id: string;
    status: "SCHEDULED" | "ACTIVATED" | "CANCELLED" | "FAILED";
    effective_from: string;
    failure_code: string | null;
  };
};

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

export function useRunDiscountAuthorityPolicySimulation(orgId: string, changeSetId: string) {
  return useMutation<
    PolicySimulation,
    Error,
    {
      expected_version: number;
      validation_id: string;
      scenario_set_id: string;
      scenario_set_version: number;
      mode: "SYNTHETIC";
      scenarios: Array<{
        scenario_id: string;
        label: string;
        context: Record<string, unknown>;
        effective_at: string;
      }>;
    }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/simulate`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) },
      );
      return handleRes<PolicySimulation>(res);
    },
  });
}

export function useAssessDiscountAuthorityPolicy(
  orgId: string,
  changeSetId: string,
  assessment: "impact-assessment" | "conflict-check",
) {
  return useMutation<PolicyAssessment, Error, { expected_version: number; effective_from: string }>({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/${assessment}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) },
      );
      return handleRes<PolicyAssessment>(res);
    },
  });
}

export function useAssignDiscountPolicyReviewer(orgId: string, changeSetId: string) {
  return useMutation<
    PolicyReviewAssignment,
    Error,
    { expected_version: number; effective_from: string; assigned_reviewer_user_id: string }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/review-assignments`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) },
      );
      return handleRes<PolicyReviewAssignment>(res);
    },
  });
}

export function useLatestDiscountPolicyReviewAssignment(
  orgId: string,
  changeSetId: string,
  enabled: boolean,
) {
  return useQuery<PolicyReviewAssignment | null>({
    queryKey: ["discount-policy-review-assignment", orgId, changeSetId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/review-assignments/latest`,
        { method: "GET" },
      );
      return handleRes<PolicyReviewAssignment | null>(res);
    },
    enabled: isUuid(orgId) && isUuid(changeSetId) && enabled,
    retry: false,
  });
}

export function useSubmitDiscountPolicyReview(orgId: string, changeSetId: string) {
  return useMutation<
    PolicyReview,
    Error,
    {
      expected_version: number;
      effective_from: string;
      assignment_id: string;
      decision: "ACCEPT" | "RETURN" | "REJECT";
      rationale: string;
    }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/review`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) },
      );
      return handleRes<PolicyReview>(res);
    },
  });
}

export function useDiscountPolicyGovernanceStatus(orgId: string, changeSetId: string, enabled: boolean) {
  return useQuery<PolicyGovernanceStatus | null>({
    queryKey: ["discount-policy-governance", orgId, changeSetId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/governance-status`,
        { method: "GET" },
      );
      return handleRes<PolicyGovernanceStatus>(res);
    },
    enabled: isUuid(orgId) && isUuid(changeSetId) && enabled,
    retry: false,
  });
}

export function useCastDiscountPolicyApprovalVote(orgId: string, reviewId: string) {
  const client = useQueryClient();
  return useMutation<
    { id: string; vote: "APPROVE" | "REJECT" },
    Error,
    { vote: "APPROVE" | "REJECT"; rationale: string }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-reviews/${reviewId}/approval-votes`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) },
      );
      return handleRes<{ id: string; vote: "APPROVE" | "REJECT" }>(res);
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["discount-policy-governance", orgId] });
    },
  });
}

export function usePromoteDiscountAuthorityChangeSet(orgId: string, changeSetId: string) {
  const client = useQueryClient();
  return useMutation<
    { id: string; status: "SCHEDULED" | "ACTIVATED" | "CANCELLED" | "FAILED" },
    Error,
    { expected_version: number; review_id: string }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/promote`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) },
      );
      return handleRes<{ id: string; status: "SCHEDULED" | "ACTIVATED" | "CANCELLED" | "FAILED" }>(res);
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["discount-policy-promotion", orgId, changeSetId] }),
        client.invalidateQueries({ queryKey: ["discount-policy-governance", orgId, changeSetId] }),
      ]);
    },
  });
}

export function useDiscountPolicyPromotionStatus(orgId: string, changeSetId: string, enabled: boolean) {
  return useQuery<PolicyPromotionStatus | null>({
    queryKey: ["discount-policy-promotion", orgId, changeSetId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/policies/change-sets/${changeSetId}/promotion`,
        { method: "GET" },
      );
      return handleRes<PolicyPromotionStatus | null>(res);
    },
    enabled: isUuid(orgId) && isUuid(changeSetId) && enabled,
    retry: false,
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
