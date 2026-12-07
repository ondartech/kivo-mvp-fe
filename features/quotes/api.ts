"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { fetchWithAuth } from "@/lib/api-client";
import { env } from "@/lib/env";
import { isUuid } from "@/lib/experience/ask-runtime";
import { buildQuoteListParams } from "./branching";

export type QuoteStatus =
  | "DRAFT"
  | "SENT"
  | "ACCEPTED"
  | "REJECTED"
  | "EXPIRED"
  | "CANCELLED";

export type QuoteArchetype =
  | "SERVICE"
  | "PROJECT"
  | "PRODUCT"
  | "TRADE"
  | "PROFESSIONAL";

export type QuoteLine = {
  id: string;
  line_number: number;
  description: string;
  quantity: string;
  unit_price: string;
  discount_amount: string;
  tax_code_id: string | null;
  tax_rate: string | null;
  tax_amount: string;
  line_total: string;
  item_name: string | null;
  commercial_item_id: string | null;
  variant_id: string | null;
};

export type Quote = {
  id: string;
  organization_id: string;
  branch_id: string;
  customer_id: string;
  project_id: string | null;
  quote_number: string;
  quote_version: number;
  supersedes_id: string | null;
  archetype: QuoteArchetype | null;
  status: QuoteStatus;
  currency: string;
  valid_until: string | null;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  charge_total: string;
  grand_total: string;
  pricing_authority_hash?: string | null;
  notes: string | null;
  terms: string | null;
  converted_invoice_id: string | null;
  sent_at: string | null;
  accepted_at: string | null;
  rejected_at: string | null;
  expired_at: string | null;
  cancelled_at: string | null;
  delivery_state: string;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
  line_items: QuoteLine[];
};

export type QuoteList = {
  data: Quote[];
  next_cursor: string | null;
};

export type QuoteLineInput = {
  description: string;
  quantity: string;
  unit_price: string;
  discount_amount?: string;
  tax_code_id?: string | null;
  tax_rate?: string | null;
  commercial_item_id?: string | null;
  variant_id?: string | null;
};

export type QuoteCreateInput = {
  branch_id: string;
  customer_id: string;
  project_id?: string | null;
  archetype?: QuoteArchetype | null;
  currency: string;
  valid_until?: string | null;
  notes?: string | null;
  terms?: string | null;
  discount_total?: string;
  charge_total?: string;
  line_items: QuoteLineInput[];
};

export type QuoteCalculatePreview = {
  preview: true;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  charge_total: string;
  grand_total: string;
  line_totals: Array<{
    line_number: number;
    quantity: string;
    unit_price: string;
    discount_amount: string;
    tax_code_id: string | null;
    tax_rate: string | null;
    tax_amount: string;
    line_total: string;
  }>;
};

export type QuoteDiscountPreviewAdjustment = {
  adjustment_id: string;
  adjustment_version: number;
  pricing_agreement_id: string;
  pricing_agreement_version: number;
  code: string;
  offer_id: string | null;
  offer_component_id: string | null;
  adjustment_type: "PERCENT_DISCOUNT" | "FIXED_UNIT_DISCOUNT";
  application_stage: "PRE_PRICE" | "POST_PRICE_DISCOUNT";
  value: string;
  currency: string | null;
  basis_unit_amount: string;
  delta_unit_amount: string;
  result_unit_amount: string;
};

export type QuoteDiscountPreviewDiagnostic = {
  adjustment_id: string;
  adjustment_version: number;
  pricing_agreement_id: string;
  pricing_agreement_version: number;
  code: string;
  target_type: "ALL_LINES" | "ITEM" | "ITEM_VARIANT" | "OFFER_COMPONENT";
  stacking_mode: "STACK" | "EXCLUSIVE";
  stacking_key: string | null;
  application_stage: "PRE_PRICE" | "POST_PRICE_DISCOUNT";
  decision:
    | "APPLIED"
    | "APPLIED_THEN_MODIFIED"
    | "EXCLUSIVE_SUPERSEDED"
    | "NOT_MATCHED";
  reason: string;
};

export type QuoteDiscountPreviewLine = {
  line_ordinal: number;
  source_line_ordinal: number | null;
  tier_slice_ordinal: number | null;
  item_id: string;
  variant_id: string | null;
  quantity: string;
  list_unit_amount: string;
  configured_unit_amount: string;
  selected_unit_amount: string;
  list_extended_amount: string;
  configured_extended_amount: string;
  selected_extended_amount: string;
  configured_discount_amount: string;
  discretionary_concession_amount: string;
  net_discount_amount: string;
  pricing_source: "TRACE" | "OVERRIDE";
  pricing_override_id: string | null;
  adjustments: QuoteDiscountPreviewAdjustment[];
  diagnostics: QuoteDiscountPreviewDiagnostic[];
};

export type PricingOverride = {
  id: string;
  pricing_trace_id: string;
  trace_hash: string;
  line_ordinal: number;
  line_item_id: string;
  line_variant_id: string | null;
  currency: string;
  basis_unit_amount: string;
  requested_unit_amount: string;
  requested_extended_amount: string;
  discount_percent: string | null;
  reason_code: string;
  reason_text: string;
  status: "PROPOSED" | "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "CANCELLED";
  approval_required: boolean;
  approval_policy_id: string | null;
  approval_request_id: string | null;
  version: number;
  proposal_hash: string;
  proposed_by_user_id: string;
  decided_by_user_id: string | null;
  decided_at: string | null;
  effective: boolean;
};

export type QuotePricingSelection = {
  id: string;
  quote_id: string;
  quote_version: number;
  pricing_trace_id: string;
  pricing_trace_hash: string;
  selection_hash: string;
  version: number;
  selected_final_total: string;
  selected_overrides: Array<{
    pricing_override_id: string;
    line_ordinal: number;
    proposal_hash: string;
  }>;
  effective_lines: Array<{
    line_ordinal: number;
    selection_id: string | null;
    item_id: string;
    variant_id: string | null;
  }>;
};

export type QuoteDiscountPreview = {
  quote_id: string;
  quote_version: number;
  currency: string;
  pricing_trace_id: string;
  pricing_trace_hash: string;
  pricing_selection_hash: string;
  list_total: string;
  configured_total: string;
  selected_total: string;
  configured_discount_amount: string;
  discretionary_concession_amount: string;
  net_discount_amount: string;
  net_discount_percent: string;
  lines: QuoteDiscountPreviewLine[];
};

export type DiscountAnalyticsGroup = {
  key: string;
  label: string;
  currency: string;
  quote_count: number;
  list_total: string;
  configured_total: string;
  selected_total: string;
  configured_discount_amount: string;
  discretionary_concession_amount: string;
  net_discount_amount: string;
  override_count: number;
};

export type DiscountAnalytics = {
  organization_id: string;
  currency: string;
  from_date: string;
  to_date: string;
  group_by: "BRANCH" | "PRICING_ACTOR" | "TEAM" | "CUSTOMER" | "PRODUCT" | "CHANNEL" | "MONTH";
  data_as_of: string;
  snapshot_count: number;
  quote_count: number;
  status_counts: Record<string, number>;
  list_total: string;
  configured_total: string;
  selected_total: string;
  configured_discount_amount: string;
  discretionary_concession_amount: string;
  net_discount_amount: string;
  net_discount_percent: string;
  override_count: number;
  requested_concession_amount: string;
  approved_concession_amount: string;
  selected_concession_amount: string;
  concession_request_count: number;
  approved_concession_count: number;
  groups: DiscountAnalyticsGroup[];
};

export type DiscountOperationItem = {
  record_type: "LINE_OVERRIDE" | "PACKAGE_CONCESSION";
  record_id: string;
  branch_id: string;
  pricing_trace_id: string;
  quote_id: string | null;
  line_ordinal: number | null;
  currency: string;
  status: string;
  reason_code: string;
  requested_discount_amount: string;
  requested_discount_percent: string | null;
  expires_at: string | null;
  approval_required: boolean;
  approval_request_id: string | null;
  approval_status: string | null;
  created_at: string;
  anomaly_code: string | null;
};

export type DiscountPolicyConflict = {
  change_set_id: string;
  title: string;
  scope_type: string;
  scope_id: string | null;
  version: number;
  candidate_configuration_hash: string;
  validation_status: "INVALID" | "STALE_BASE";
  diagnostics: Array<Record<string, unknown>>;
  updated_at: string;
};

export type DiscountOperations = {
  organization_id: string;
  branch_id: string | null;
  data_as_of: string;
  source_record_count: number;
  pending_approval_count: number;
  expired_concession_count: number;
  rejected_concession_count: number;
  policy_conflict_count: number;
  integrity_anomaly_count: number;
  pending_approvals: DiscountOperationItem[];
  expired_concessions: DiscountOperationItem[];
  rejected_concessions: DiscountOperationItem[];
  policy_conflicts: DiscountPolicyConflict[];
  integrity_anomalies: DiscountOperationItem[];
};

export type QuoteHistory = {
  quote_id: string;
  quote_number: string;
  status: QuoteStatus;
  timeline: Array<{
    kind: string;
    at: string | null;
    actor: Record<string, unknown> | null;
    metadata: Record<string, unknown> | null;
  }>;
};

export type QuoteConversion = {
  quote_id: string;
  invoice_id: string;
};

function baseUrl(orgId: string) {
  return `${env.NEXT_PUBLIC_API_URL.replace(/\/$/, "")}/api/v1/organizations/${orgId}`;
}

async function handleRes<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = body?.error ?? body;
    throw Object.assign(
      new Error(err?.message ?? `Request failed ${res.status}`),
      {
        status: res.status,
        code: err?.code,
        details: err?.details,
        requestId: err?.request_id,
      },
    );
  }
  return res.json() as Promise<T>;
}

export function useQuotes(
  orgId: string,
  opts: {
    branchId?: string | null;
    customerId?: string | null;
    projectId?: string | null;
    status?: QuoteStatus | null;
    cursor?: string | null;
    limit?: number;
    enabled?: boolean;
  } = {},
) {
  const params = buildQuoteListParams(opts);
  return useQuery<QuoteList>({
    queryKey: [
      "quotes",
      orgId,
      opts.branchId ?? null,
      opts.customerId ?? null,
      opts.projectId ?? null,
      opts.status ?? null,
      opts.cursor ?? null,
      opts.limit ?? 20,
    ],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes?${params.toString()}`,
        { method: "GET" },
      );
      return handleRes<QuoteList>(res);
    },
    enabled: isUuid(orgId) && (opts.enabled ?? true),
    placeholderData: (previous) => previous,
  });
}

export function useQuote(orgId: string, quoteId: string) {
  return useQuery<Quote>({
    queryKey: ["quote", orgId, quoteId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/${quoteId}`,
        { method: "GET" },
      );
      return handleRes<Quote>(res);
    },
    enabled: isUuid(orgId) && isUuid(quoteId),
  });
}

export function useDiscountAnalytics(
  orgId: string,
  input: {
    currency: string;
    fromDate: string;
    toDate: string;
    groupBy: DiscountAnalytics["group_by"];
    branchId?: string | null;
  },
  enabled = true,
) {
  const params = new URLSearchParams({
    currency: input.currency,
    from_date: input.fromDate,
    to_date: input.toDate,
    group_by: input.groupBy,
  });
  if (input.branchId) params.set("branch_id", input.branchId);

  return useQuery<DiscountAnalytics>({
    queryKey: [
      "discount-analytics",
      orgId,
      input.currency,
      input.fromDate,
      input.toDate,
      input.groupBy,
      input.branchId ?? null,
    ],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/discount-analytics?${params.toString()}`,
        { method: "GET" },
      );
      return handleRes<DiscountAnalytics>(res);
    },
    enabled: isUuid(orgId) && enabled && Boolean(input.currency && input.fromDate && input.toDate),
  });
}

export function useDiscountOperations(
  orgId: string,
  input: { branchId?: string | null; queueSize?: number },
  enabled = true,
) {
  const params = new URLSearchParams({
    queue_size: String(input.queueSize ?? 100),
  });
  if (input.branchId) params.set("branch_id", input.branchId);

  return useQuery<DiscountOperations>({
    queryKey: ["discount-operations", orgId, input.branchId ?? null, input.queueSize ?? 100],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/discount-operations?${params.toString()}`,
        { method: "GET" },
      );
      return handleRes<DiscountOperations>(res);
    },
    enabled: isUuid(orgId) && enabled,
  });
}

export function useQuoteDiscountPreview(
  orgId: string,
  quoteId: string,
  enabled = true,
) {
  return useQuery<QuoteDiscountPreview>({
    queryKey: ["quote-discount-preview", orgId, quoteId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/${quoteId}/discount-preview`,
        { method: "GET" },
      );
      return handleRes<QuoteDiscountPreview>(res);
    },
    enabled: isUuid(orgId) && isUuid(quoteId) && enabled,
  });
}

export function useQuotePricingSelection(
  orgId: string,
  quoteId: string,
  enabled = true,
) {
  return useQuery<QuotePricingSelection>({
    queryKey: ["quote-pricing-selection", orgId, quoteId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/${quoteId}/pricing-selection`,
        { method: "GET" },
      );
      return handleRes<QuotePricingSelection>(res);
    },
    enabled: isUuid(orgId) && isUuid(quoteId) && enabled,
  });
}

export function useQuotePricingOverrides(
  orgId: string,
  traceId: string,
  enabled = true,
) {
  return useQuery<{ data: PricingOverride[] }>({
    queryKey: ["quote-pricing-overrides", orgId, traceId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/catalog/pricing/traces/${traceId}/overrides?limit=250`,
        { method: "GET" },
      );
      return handleRes<{ data: PricingOverride[] }>(res);
    },
    enabled: isUuid(orgId) && isUuid(traceId) && enabled,
  });
}

export function useProposeQuotePricingOverride(orgId: string) {
  const client = useQueryClient();
  return useMutation<
    PricingOverride,
    Error,
    {
      traceId: string;
      lineOrdinal: number;
      requestedUnitAmount: string;
      reasonCode: string;
      reasonText: string;
      expectedItemId: string;
      expectedVariantId: string | null;
      expectedSelectionId: string | null;
    }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/catalog/pricing/traces/${input.traceId}/overrides`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            line_ordinal: input.lineOrdinal,
            requested_unit_amount: input.requestedUnitAmount,
            reason_code: input.reasonCode,
            reason_text: input.reasonText,
            expected_item_id: input.expectedItemId,
            expected_variant_id: input.expectedVariantId,
            expected_selection_id: input.expectedSelectionId,
          }),
        },
      );
      return handleRes<PricingOverride>(res);
    },
    onSuccess: (result) => {
      client.invalidateQueries({
        queryKey: ["quote-pricing-overrides", orgId, result.pricing_trace_id],
      });
    },
  });
}

export function useSetQuotePricingSelection(orgId: string, quoteId: string) {
  const client = useQueryClient();
  return useMutation<
    QuotePricingSelection,
    Error,
    { traceId: string; overrideIds: string[]; expectedVersion: number }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/${quoteId}/pricing-selection`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            pricing_trace_id: input.traceId,
            pricing_override_ids: input.overrideIds,
            expected_version: input.expectedVersion,
          }),
        },
      );
      return handleRes<QuotePricingSelection>(res);
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["quote-pricing-selection", orgId, quoteId] }),
        client.invalidateQueries({ queryKey: ["quote-discount-preview", orgId, quoteId] }),
        client.invalidateQueries({ queryKey: ["quote", orgId, quoteId] }),
      ]);
    },
  });
}

export function useQuoteHistory(orgId: string, quoteId: string) {
  return useQuery<QuoteHistory>({
    queryKey: ["quote-history", orgId, quoteId],
    queryFn: async () => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/${quoteId}/history`,
        { method: "GET" },
      );
      return handleRes<QuoteHistory>(res);
    },
    enabled: isUuid(orgId) && isUuid(quoteId),
  });
}

export function useCalculateQuotePreview(orgId: string) {
  return useMutation<
    QuoteCalculatePreview,
    Error,
    {
      line_items: QuoteLineInput[];
      discount_total?: string;
      charge_total?: string;
      currency: string;
    }
  >({
    mutationFn: async (input) => {
      const res = await fetchWithAuth(`${baseUrl(orgId)}/quotes/calculate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      return handleRes<QuoteCalculatePreview>(res);
    },
  });
}

export function useCreateQuote(orgId: string) {
  const queryClient = useQueryClient();

  return useMutation<
    Quote,
    Error,
    { input: QuoteCreateInput; idempotencyKey: string }
  >({
    mutationFn: async ({ input, idempotencyKey }) => {
      const res = await fetchWithAuth(`${baseUrl(orgId)}/quotes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(input),
      });
      return handleRes<Quote>(res);
    },
    onSuccess: (quote) => {
      queryClient.invalidateQueries({ queryKey: ["quotes", orgId] });
      queryClient.setQueryData(["quote", orgId, quote.id], quote);
    },
  });
}

export function useSendQuote(orgId: string, quoteId: string) {
  const queryClient = useQueryClient();

  return useMutation<Quote, Error, string>({
    mutationFn: async (idempotencyKey) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/${quoteId}/send`,
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey },
        },
      );
      return handleRes<Quote>(res);
    },
    onSuccess: (quote) => {
      queryClient.setQueryData(["quote", orgId, quoteId], quote);
      queryClient.invalidateQueries({ queryKey: ["quotes", orgId] });
      queryClient.invalidateQueries({
        queryKey: ["quote-history", orgId, quoteId],
      });
    },
  });
}

export function useConvertQuoteToInvoice(orgId: string, quoteId: string) {
  const queryClient = useQueryClient();

  return useMutation<QuoteConversion, Error, string>({
    mutationFn: async (idempotencyKey) => {
      const res = await fetchWithAuth(
        `${baseUrl(orgId)}/quotes/${quoteId}/convert`,
        {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey },
        },
      );
      return handleRes<QuoteConversion>(res);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["quote", orgId, quoteId] });
      queryClient.invalidateQueries({ queryKey: ["quotes", orgId] });
      queryClient.invalidateQueries({ queryKey: ["invoices", orgId] });
      queryClient.invalidateQueries({
        queryKey: ["quote-history", orgId, quoteId],
      });
    },
  });
}
