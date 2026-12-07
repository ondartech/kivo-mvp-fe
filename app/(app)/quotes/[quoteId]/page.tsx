"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { EmptyState, ErrorState } from "@/components/kivo/empty-state";
import { PageHeader } from "@/components/kivo/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useCustomer } from "@/features/customers/api";
import { useOperatingBranches } from "@/features/organization/api";
import { useProjects } from "@/features/projects/api";
import {
  useConvertQuoteToInvoice,
  useQuote,
  useQuoteDiscountPreview,
  useQuoteHistory,
  useSendQuote,
  useQuotePricingSelection,
  useQuotePricingOverrides,
  useProposeQuotePricingOverride,
  useSetQuotePricingSelection,
} from "@/features/quotes/api";
import { useTaxCodes } from "@/features/tax/api";
import { findTaxCode } from "@/features/tax/document";
import {
  canConvertQuote,
  canSendQuote,
  quoteActionErrorMessage,
  quoteStatusVariant,
} from "@/features/quotes/quotes";
import { useActiveOrganizationId } from "@/hooks/use-active-organization";
import { formatMoney } from "@/lib/money";

function humanize(value: string) {
  return value
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function shortId(value: string) {
  return value.slice(0, 8);
}

function formatTimestamp(value: string | null) {
  if (!value) return "—";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

export default function QuoteDetailPage() {
  const { quoteId } = useParams<{ quoteId: string }>();
  const router = useRouter();
  const orgId = useActiveOrganizationId() ?? "";

  const quote = useQuote(orgId, quoteId);
  const history = useQuoteHistory(orgId, quoteId);
  const discountPreview = useQuoteDiscountPreview(
    orgId,
    quoteId,
    Boolean(quote.data?.pricing_authority_hash),
  );
  const pricingSelection = useQuotePricingSelection(
    orgId,
    quoteId,
    Boolean(discountPreview.data),
  );
  const pricingOverrides = useQuotePricingOverrides(
    orgId,
    discountPreview.data?.pricing_trace_id ?? "",
    Boolean(discountPreview.data),
  );
  const proposePricingOverride = useProposeQuotePricingOverride(orgId);
  const setPricingSelection = useSetQuotePricingSelection(orgId, quoteId);
  const [overrideLineOrdinal, setOverrideLineOrdinal] = useState("");
  const [requestedUnitAmount, setRequestedUnitAmount] = useState("");
  const [overrideReasonCode, setOverrideReasonCode] = useState("DISCOUNT_REQUEST");
  const [overrideReasonText, setOverrideReasonText] = useState("");
  const [selectedOverrideIds, setSelectedOverrideIds] = useState<string[]>([]);
  const branchAccess = useOperatingBranches(orgId);
  const taxCodes = useTaxCodes(orgId);

  const customer = useCustomer(orgId, quote.data?.customer_id ?? "");
  const projects = useProjects(orgId, {
    branchId: quote.data?.branch_id ?? null,
    customerId: quote.data?.customer_id ?? null,
    limit: 100,
    enabled: Boolean(quote.data?.branch_id && quote.data?.customer_id),
  });

  const sendQuote = useSendQuote(orgId, quoteId);
  const convertQuote = useConvertQuoteToInvoice(orgId, quoteId);
  const sendKey = useRef<string | null>(null);
  const convertKey = useRef<string | null>(null);

  useEffect(() => {
    if (pricingSelection.data) {
      setSelectedOverrideIds(
        pricingSelection.data.selected_overrides.map((item) => item.pricing_override_id),
      );
    }
  }, [pricingSelection.data]);

  const branchById = useMemo(
    () =>
      new Map(
        (branchAccess.data?.branches ?? []).map((branch) => [branch.id, branch]),
      ),
    [branchAccess.data?.branches],
  );
  const projectById = useMemo(
    () =>
      new Map(
        (projects.data?.data ?? []).map((project) => [project.id, project]),
      ),
    [projects.data?.data],
  );

  if (!orgId) {
    return (
      <EmptyState
        title="Organization context required"
        description="Select an organization workspace before opening a Quote."
      />
    );
  }

  if (quote.isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (quote.isError) {
    return (
      <ErrorState
        title="Quote unavailable"
        description={
          quote.error instanceof Error
            ? quote.error.message
            : "The Quote request failed."
        }
        retry={{ label: "Retry", onClick: () => void quote.refetch() }}
      />
    );
  }

  const record = quote.data;
  if (!record) {
    return (
      <EmptyState
        title="Quote unavailable"
        description="No Quote data was returned."
      />
    );
  }

  const branch = branchById.get(record.branch_id);
  const project = record.project_id
    ? projectById.get(record.project_id)
    : null;
  const branchLabel = branch
    ? `${branch.code} · ${branch.name}`
    : shortId(record.branch_id);
  const customerLabel =
    customer.data?.name ?? shortId(record.customer_id);

  const handleSend = async () => {
    if (
      !window.confirm(
        "Send this Quote? Ondar will freeze the customer-facing proposal snapshot and the sent Quote becomes immutable.",
      )
    ) {
      return;
    }
    sendKey.current ??= crypto.randomUUID();

    try {
      await sendQuote.mutateAsync(sendKey.current);
      sendKey.current = null;
      toast.success("Quote sent");
    } catch (error) {
      toast.error(quoteActionErrorMessage(error));
    }
  };

  const handleConvert = async () => {
    convertKey.current ??= crypto.randomUUID();

    try {
      const result = await convertQuote.mutateAsync(convertKey.current);
      convertKey.current = null;
      toast.success("Invoice draft created");
      router.push(`/app/invoices/${result.invoice_id}`);
    } catch (error) {
      toast.error(quoteActionErrorMessage(error));
    }
  };

  const handleProposeOverride = async () => {
    const preview = discountPreview.data;
    const selection = pricingSelection.data;
    const lineOrdinal = Number(overrideLineOrdinal);
    const line = preview?.lines.find((item) => item.line_ordinal === lineOrdinal);
    const selectedLine = selection?.effective_lines.find(
      (item) => item.line_ordinal === lineOrdinal,
    );
    const requested = Number(requestedUnitAmount);
    if (
      !preview ||
      !selection ||
      !line ||
      !Number.isFinite(requested) ||
      requested < 0 ||
      requested >= Number(line.selected_unit_amount) ||
      overrideReasonText.trim().length < 3 ||
      overrideReasonCode.trim().length < 2
    ) {
      toast.error("Enter a lower unit price and a reason of at least three characters.");
      return;
    }
    try {
      const result = await proposePricingOverride.mutateAsync({
        traceId: preview.pricing_trace_id,
        lineOrdinal,
        requestedUnitAmount: requestedUnitAmount.trim(),
        reasonCode: overrideReasonCode.trim().toUpperCase(),
        reasonText: overrideReasonText.trim(),
        expectedItemId: line.item_id,
        expectedVariantId: line.variant_id,
        expectedSelectionId: selectedLine?.selection_id ?? null,
      });
      await pricingOverrides.refetch();
      setRequestedUnitAmount("");
      setOverrideReasonText("");
      toast.success(
        result.status === "APPROVED"
          ? "Discount concession approved and ready for explicit selection"
          : "Discount concession submitted for approval",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not propose discount");
    }
  };

  const handleApplySelectedOverrides = async () => {
    const preview = discountPreview.data;
    const selection = pricingSelection.data;
    if (!preview || !selection || record.status !== "DRAFT") return;
    try {
      await setPricingSelection.mutateAsync({
        traceId: preview.pricing_trace_id,
        overrideIds: selectedOverrideIds,
        expectedVersion: selection.version,
      });
      toast.success("Quote pricing selection updated");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update Quote pricing");
    }
  };

  const selectedIdsChanged = Boolean(
    pricingSelection.data &&
      [...selectedOverrideIds].sort().join("|") !==
        pricingSelection.data.selected_overrides
          .map((item) => item.pricing_override_id)
          .sort()
          .join("|"),
  );

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={`${branchLabel} · Version ${record.quote_version}`}
        title={record.quote_number}
        description={`${customerLabel}${project ? ` · ${project.name}` : ""}`}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" asChild>
              <Link href="/app/quotes">All quotes</Link>
            </Button>
            {canSendQuote(record) ? (
              <Button
                disabled={sendQuote.isPending}
                onClick={() => void handleSend()}
              >
                {sendQuote.isPending ? "Sending…" : "Send quote"}
              </Button>
            ) : null}
            {canConvertQuote(record) ? (
              <Button
                disabled={convertQuote.isPending}
                onClick={() => void handleConvert()}
              >
                {convertQuote.isPending
                  ? "Creating invoice…"
                  : "Create invoice"}
              </Button>
            ) : null}
            {record.converted_invoice_id ? (
              <Button asChild>
                <Link href={`/app/invoices/${record.converted_invoice_id}`}>
                  Open invoice
                </Link>
              </Button>
            ) : null}
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={quoteStatusVariant(record.status)}>
          {humanize(record.status)}
        </Badge>
        <Badge variant="neutral">{branchLabel}</Badge>
        {record.archetype ? (
          <Badge variant="neutral">{humanize(record.archetype)}</Badge>
        ) : null}
        <span className="text-sm text-muted-foreground">
          {record.valid_until
            ? `Valid until ${record.valid_until}`
            : "No validity end date"}
        </span>
      </div>

      <Card>
        <CardContent className="p-5">
          <div className="grid gap-5 lg:grid-cols-[1fr_auto]">
            <div>
              <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Proposal total
              </div>
              <div className="mt-1 text-3xl font-semibold tabular-nums">
                {formatMoney(record.grand_total, record.currency)}
              </div>
              <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
                This is commercial proposal value, not a Receivable. Financial
                obligation begins only after a separate Invoice is created and issued.
              </p>
            </div>
            <div className="grid min-w-64 gap-1 text-sm">
              <div className="flex justify-between gap-6">
                <span className="text-muted-foreground">Subtotal</span>
                <span className="tabular-nums">
                  {formatMoney(record.subtotal, record.currency)}
                </span>
              </div>
              <div className="flex justify-between gap-6">
                <span className="text-muted-foreground">Discount</span>
                <span className="tabular-nums">
                  {formatMoney(record.discount_total, record.currency)}
                </span>
              </div>
              <div className="flex justify-between gap-6">
                <span className="text-muted-foreground">Tax</span>
                <span className="tabular-nums">
                  {formatMoney(record.tax_total, record.currency)}
                </span>
              </div>
              <div className="flex justify-between gap-6">
                <span className="text-muted-foreground">Charges</span>
                <span className="tabular-nums">
                  {formatMoney(record.charge_total, record.currency)}
                </span>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {record.pricing_authority_hash ? (
        <Card>
          <CardContent className="space-y-4 p-5">
            <div>
              <div className="text-sm font-semibold">Discount breakdown</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Verified from the selected CPQ pricing trace. Configured discounts
                and approved discretionary concessions are shown separately; this
                explanation does not apply another discount to the Quote.
              </p>
            </div>
            {discountPreview.isLoading ? (
              <div className="grid gap-2 sm:grid-cols-4">
                {Array.from({ length: 4 }).map((_, index) => (
                  <Skeleton key={index} className="h-16 w-full" />
                ))}
              </div>
            ) : discountPreview.isError ? (
              <div className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
                Discount evidence is temporarily unavailable. The Quote's pricing
                authority remains unchanged.
                <Button
                  className="ml-2"
                  size="sm"
                  variant="outline"
                  onClick={() => void discountPreview.refetch()}
                >
                  Retry
                </Button>
              </div>
            ) : discountPreview.data ? (
              <>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                  {([
                    ["Basis price", discountPreview.data.list_total],
                    ["Configured price", discountPreview.data.configured_total],
                    ["Selected price", discountPreview.data.selected_total],
                    [
                      `Net discount · ${Number(discountPreview.data.net_discount_percent).toFixed(2)}%`,
                      discountPreview.data.net_discount_amount,
                    ],
                  ] as Array<[string, string]>).map(([label, value]) => (
                    <div key={label} className="rounded-md border p-3">
                      <div className="text-xs text-muted-foreground">{label}</div>
                      <div className="mt-1 font-semibold tabular-nums">
                        {formatMoney(value, record.currency)}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="grid gap-2 text-sm sm:grid-cols-2">
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Configured discounts</span>
                    <span className="tabular-nums">
                      {formatMoney(
                        discountPreview.data.configured_discount_amount,
                        record.currency,
                      )}
                    </span>
                  </div>
                  <div className="flex justify-between gap-4">
                    <span className="text-muted-foreground">Discretionary concession</span>
                    <span className="tabular-nums">
                      {formatMoney(
                        discountPreview.data.discretionary_concession_amount,
                        record.currency,
                      )}
                    </span>
                  </div>
                </div>
                {record.status === "DRAFT" ? (
                  <div className="space-y-4 rounded-md border p-4">
                    <div>
                      <div className="text-sm font-semibold">Discretionary line concessions</div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Request a lower unit price against the immutable selected trace. The server evaluates seller authority and canonical approval policy. Approved concessions are not applied until explicitly selected below.
                      </p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="space-y-1 text-xs font-medium text-muted-foreground">
                        Pricing line
                        <select
                          value={overrideLineOrdinal}
                          onChange={(event) => {
                            const next = event.target.value;
                            setOverrideLineOrdinal(next);
                            const line = discountPreview.data?.lines.find(
                              (item) => item.line_ordinal === Number(next),
                            );
                            setRequestedUnitAmount(line?.selected_unit_amount ?? "");
                          }}
                          className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
                        >
                          <option value="">Choose a line</option>
                          {discountPreview.data.lines.map((line) => (
                            <option key={line.line_ordinal} value={line.line_ordinal}>
                              Line {line.line_ordinal + 1} · {formatMoney(line.selected_unit_amount, record.currency)} / unit
                              {line.tier_slice_ordinal !== null ? ` · tier slice ${line.tier_slice_ordinal + 1}` : ""}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="space-y-1 text-xs font-medium text-muted-foreground">
                        Requested unit price
                        <input
                          type="number"
                          min="0"
                          step="0.000001"
                          value={requestedUnitAmount}
                          onChange={(event) => setRequestedUnitAmount(event.target.value)}
                          className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
                          placeholder="Enter lower unit price"
                        />
                      </label>
                      <label className="space-y-1 text-xs font-medium text-muted-foreground">
                        Reason code
                        <input
                          value={overrideReasonCode}
                          onChange={(event) => setOverrideReasonCode(event.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))}
                          maxLength={64}
                          className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
                        />
                      </label>
                      <label className="space-y-1 text-xs font-medium text-muted-foreground sm:col-span-2">
                        Business justification
                        <textarea
                          value={overrideReasonText}
                          onChange={(event) => setOverrideReasonText(event.target.value)}
                          rows={2}
                          maxLength={2000}
                          className="w-full rounded-md border bg-background p-3 text-sm font-normal text-foreground"
                          placeholder="Explain why this customer concession is being requested"
                        />
                      </label>
                    </div>
                    <Button
                      variant="outline"
                      disabled={
                        !overrideLineOrdinal ||
                        !requestedUnitAmount ||
                        overrideReasonText.trim().length < 3 ||
                        overrideReasonCode.trim().length < 2 ||
                        proposePricingOverride.isPending
                      }
                      onClick={() => void handleProposeOverride()}
                    >
                      {proposePricingOverride.isPending ? "Submitting…" : "Request discount concession"}
                    </Button>
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-semibold">Existing concessions on this trace</div>
                        <Button size="sm" variant="ghost" onClick={() => void pricingOverrides.refetch()} disabled={pricingOverrides.isFetching}>
                          {pricingOverrides.isFetching ? "Refreshing…" : "Refresh statuses"}
                        </Button>
                      </div>
                      {pricingOverrides.isLoading ? (
                        <Skeleton className="h-16 w-full" />
                      ) : pricingOverrides.isError ? (
                        <div className="text-xs text-muted-foreground">
                          Concession records could not be loaded.
                          <Button size="sm" variant="ghost" onClick={() => void pricingOverrides.refetch()}>Retry</Button>
                        </div>
                      ) : (pricingOverrides.data?.data ?? []).length ? (
                        (pricingOverrides.data?.data ?? []).map((override) => (
                          <label key={override.id} className="flex items-start gap-3 rounded-md border p-3 text-xs">
                            <input
                              type="checkbox"
                              checked={selectedOverrideIds.includes(override.id)}
                              disabled={override.status !== "APPROVED" || !override.effective}
                              onChange={(event) => setSelectedOverrideIds((current) =>
                                event.target.checked
                                  ? [...current, override.id]
                                  : current.filter((id) => id !== override.id),
                              )}
                              className="mt-0.5"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-center gap-2 font-medium">
                                Line {override.line_ordinal + 1}
                                <Badge variant={
                                  override.status === "APPROVED" ? "success" :
                                    override.status === "REJECTED" || override.status === "CANCELLED" ? "critical" : "warning"
                                }>
                                  {humanize(override.status)}
                                </Badge>
                                {override.approval_required ? <span className="text-muted-foreground">Approval required</span> : null}
                              </span>
                              <span className="mt-1 block text-muted-foreground">
                                {formatMoney(override.basis_unit_amount, override.currency)} → {formatMoney(override.requested_unit_amount, override.currency)} / unit
                                {" · "}{override.reason_code}: {override.reason_text}
                              </span>
                              {override.approval_request_id ? (
                                <span className="mt-1 block text-muted-foreground">
                                  Approval request {shortId(override.approval_request_id)}
                                </span>
                              ) : null}
                              {override.decided_by_user_id ? (
                                <span className="mt-1 block text-muted-foreground">
                                  Decided by {shortId(override.decided_by_user_id)}
                                  {override.decided_at ? ` · ${formatTimestamp(override.decided_at)}` : ""}
                                </span>
                              ) : null}
                            </span>
                          </label>
                        ))
                      ) : (
                        <p className="text-xs text-muted-foreground">No discretionary concessions have been proposed for this pricing trace.</p>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          Only approved, effective concessions can be selected. Selection is versioned and re-materializes the draft Quote.
                        </span>
                        <Button
                          disabled={!selectedIdsChanged || !pricingSelection.data || setPricingSelection.isPending}
                          onClick={() => void handleApplySelectedOverrides()}
                        >
                          {setPricingSelection.isPending ? "Applying…" : "Apply selected concessions"}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}
                <div className="overflow-hidden rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Line</TableHead>
                        <TableHead className="text-right">Basis</TableHead>
                        <TableHead className="text-right">Configured</TableHead>
                        <TableHead className="text-right">Selected</TableHead>
                        <TableHead className="text-right">Net discount</TableHead>
                        <TableHead>Evidence</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {discountPreview.data.lines.map((line) => {
                        const quoteLine = record.line_items[line.line_ordinal];
                        return (
                          <TableRow key={line.line_ordinal}>
                            <TableCell>
                              <div className="font-medium">
                                {quoteLine?.item_name || quoteLine?.description || `Line ${line.line_ordinal + 1}`}
                              </div>
                              <div className="text-xs text-muted-foreground">
                                Qty {line.quantity}
                                {line.tier_slice_ordinal !== null
                                  ? ` · Tier slice ${line.tier_slice_ordinal + 1}`
                                  : ""}
                              </div>
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatMoney(line.list_extended_amount, record.currency)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatMoney(line.configured_extended_amount, record.currency)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatMoney(line.selected_extended_amount, record.currency)}
                            </TableCell>
                            <TableCell className="text-right tabular-nums">
                              {formatMoney(line.net_discount_amount, record.currency)}
                            </TableCell>
                            <TableCell>
                              <div className="space-y-1">
                                {line.adjustments.map((adjustment) => (
                                  <div key={adjustment.adjustment_id} className="text-xs">
                                    <Badge variant="neutral">{adjustment.code}</Badge>
                                    <span className="ml-1 text-muted-foreground">
                                      {adjustment.application_stage.replaceAll("_", " ").toLowerCase()}
                                    </span>
                                    {adjustment.offer_component_id ? (
                                      <span className="ml-1 text-muted-foreground">
                                        · package component {adjustment.offer_component_id.slice(0, 8)}
                                      </span>
                                    ) : null}
                                  </div>
                                ))}
                                {line.diagnostics.map((diagnostic) => (
                                  <div
                                    key={`${diagnostic.adjustment_id}-${diagnostic.reason}`}
                                    className="text-xs text-muted-foreground"
                                  >
                                    {diagnostic.code}: {diagnostic.decision.replaceAll("_", " ")}
                                    {" · "}
                                    {diagnostic.reason.replaceAll("_", " ").toLowerCase()}
                                  </div>
                                ))}
                                {line.pricing_source === "OVERRIDE" ? (
                                  <Badge variant="info">Approved override</Badge>
                                ) : null}
                                {line.adjustments.length === 0 && line.diagnostics.length === 0 && line.pricing_source !== "OVERRIDE"
                                  ? <span className="text-xs text-muted-foreground">No discount adjustment</span>
                                  : null}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>#</TableHead>
              <TableHead>Description</TableHead>
              <TableHead className="text-right">Qty</TableHead>
              <TableHead className="text-right">Unit price</TableHead>
              <TableHead className="text-right">Discount</TableHead>
              <TableHead className="text-right">Tax authority / amount</TableHead>
              <TableHead className="text-right">Line total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {record.line_items.map((line) => (
              <TableRow key={line.id}>
                <TableCell>{line.line_number}</TableCell>
                <TableCell>
                  <div className="font-medium">
                    {line.item_name || line.description}
                  </div>
                  {line.item_name ? (
                    <div className="text-xs text-muted-foreground">
                      {line.description}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {line.quantity}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatMoney(line.unit_price, record.currency)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatMoney(line.discount_amount, record.currency)}
                </TableCell>
                <TableCell className="text-right">
                  <div className="font-medium tabular-nums">
                    {formatMoney(line.tax_amount, record.currency)}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {findTaxCode(
                      taxCodes.data?.data ?? [],
                      line.tax_code_id,
                    )?.code ?? "No TaxCode"}
                    {line.tax_rate ? " · " + line.tax_rate : ""}
                  </div>
                </TableCell>
                <TableCell className="text-right font-medium tabular-nums">
                  {formatMoney(line.line_total, record.currency)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {(record.notes || record.terms) ? (
        <div className="grid gap-4 md:grid-cols-2">
          {record.notes ? (
            <Card>
              <CardContent className="p-4">
                <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Notes
                </div>
                <p className="mt-2 whitespace-pre-wrap text-sm">{record.notes}</p>
              </CardContent>
            </Card>
          ) : null}
          {record.terms ? (
            <Card>
              <CardContent className="p-4">
                <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Terms
                </div>
                <p className="mt-2 whitespace-pre-wrap text-sm">{record.terms}</p>
              </CardContent>
            </Card>
          ) : null}
        </div>
      ) : null}

      <Card>
        <CardContent className="p-5">
          <div className="text-sm font-semibold">Lifecycle</div>
          {history.isLoading ? (
            <p className="mt-2 text-sm text-muted-foreground">
              Loading Quote history…
            </p>
          ) : history.isError ? (
            <p className="mt-2 text-sm text-muted-foreground">
              Quote history is temporarily unavailable.
            </p>
          ) : (history.data?.timeline.length ?? 0) === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">
              No lifecycle events were returned.
            </p>
          ) : (
            <div className="mt-3 divide-y">
              {history.data?.timeline.map((item, index) => (
                <div
                  key={`${item.kind}-${item.at ?? index}`}
                  className="grid gap-1 py-3 sm:grid-cols-[1fr_auto]"
                >
                  <div>
                    <div className="text-sm font-medium">
                      {humanize(item.kind)}
                    </div>
                    {item.metadata ? (
                      <div className="text-xs text-muted-foreground">
                        {Object.entries(item.metadata)
                          .slice(0, 3)
                          .map(([key, value]) => `${humanize(key)}: ${String(value)}`)
                          .join(" · ")}
                      </div>
                    ) : null}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {formatTimestamp(item.at)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {record.status === "DRAFT" ? (
        <Card className="border-dashed">
          <CardContent className="p-4 text-xs text-muted-foreground">
            Sending freezes the customer-facing proposal snapshot. Sent and accepted
            Quotes are historical commercial evidence rather than mutable drafts.
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
