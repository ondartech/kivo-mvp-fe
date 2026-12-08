"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { EmptyState, ErrorState } from "@/components/kivo/empty-state";
import { PageHeader } from "@/components/kivo/page-header";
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
import { useOperatingBranches, useOrganization } from "@/features/organization/api";
import { useDiscountAnalytics, type DiscountAnalytics } from "@/features/quotes/api";
import { resolveQuoteReadScope } from "@/features/quotes/branching";
import { useActiveBranchId } from "@/hooks/use-active-branch";
import { useActiveOrganizationId } from "@/hooks/use-active-organization";
import { formatMoney } from "@/lib/money";

function dateValue(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function thirtyDaysAgo() {
  const date = new Date();
  date.setDate(date.getDate() - 30);
  return dateValue(date);
}

const dimensions: Array<{ value: DiscountAnalytics["group_by"]; label: string }> = [
  { value: "BRANCH", label: "Branch" },
  { value: "PRICING_ACTOR", label: "Pricing actor" },
  { value: "TEAM", label: "Team" },
  { value: "CUSTOMER", label: "Customer" },
  { value: "PRODUCT", label: "Product" },
  { value: "CHANNEL", label: "Sales channel" },
  { value: "MONTH", label: "Month" },
];

export default function DiscountAnalyticsPage() {
  const orgId = useActiveOrganizationId() ?? "";
  const activeBranchId = useActiveBranchId();
  const branchAccess = useOperatingBranches(orgId);
  const organization = useOrganization(orgId);
  const scope = resolveQuoteReadScope(branchAccess.data, activeBranchId);

  const [currency, setCurrency] = useState("");
  useEffect(() => {
    if (!currency && organization.data?.default_currency) {
      setCurrency(organization.data.default_currency.toUpperCase());
    }
  }, [currency, organization.data?.default_currency]);
  const [fromDate, setFromDate] = useState(thirtyDaysAgo);
  const [toDate, setToDate] = useState(() => dateValue(new Date()));
  const [groupBy, setGroupBy] = useState<DiscountAnalytics["group_by"]>("BRANCH");

  const report = useDiscountAnalytics(
    orgId,
    {
      currency,
      fromDate,
      toDate,
      groupBy,
      branchId: scope.branchId,
    },
    scope.ready,
  );

  if (!orgId) {
    return (
      <EmptyState
        title="Organization context required"
        description="Select an organization workspace before viewing discount analytics."
      />
    );
  }

  const data = report.data;
  const metricCards: Array<[string, string]> = data
    ? [
        ["Basis value", data.list_total],
        ["Configured discounts", data.configured_discount_amount],
        ["Selected seller concessions", data.selected_concession_amount],
        ["Requested concessions", data.requested_concession_amount],
        ["Approved concessions", data.approved_concession_amount],
        [
          `Net discount · ${Number(data.net_discount_percent).toFixed(2)}%`,
          data.net_discount_amount,
        ],
      ]
    : [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Commercial performance"
        title="Discount analytics"
        description="Compare requested, approved and selected seller concessions against verified Quote pricing evidence."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" asChild>
              <Link href="/app/quotes/discount-operations">Discount operations</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href="/app/settings/discounts">Discount authority</Link>
            </Button>
          </div>
        }
      />

      <Card>
        <CardContent className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-5">
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            Currency
            <input
              value={currency}
              onChange={(event) => setCurrency(event.target.value.toUpperCase())}
              maxLength={3}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
              aria-label="Currency"
              placeholder={organization.data?.default_currency ?? "ISO currency"}
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            From
            <input
              type="date"
              value={fromDate}
              onChange={(event) => setFromDate(event.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
              aria-label="From date"
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            To
            <input
              type="date"
              value={toDate}
              onChange={(event) => setToDate(event.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
              aria-label="To date"
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-muted-foreground">
            Group by
            <select
              value={groupBy}
              onChange={(event) => setGroupBy(event.target.value as DiscountAnalytics["group_by"])}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
              aria-label="Group by"
            >
              {dimensions.map((dimension) => (
                <option key={dimension.value} value={dimension.value}>
                  {dimension.label}
                </option>
              ))}
            </select>
          </label>
          <div className="flex items-end">
            <Button
              className="w-full"
              variant="outline"
              disabled={report.isFetching}
              onClick={() => void report.refetch()}
            >
              {report.isFetching ? "Refreshing…" : "Refresh report"}
            </Button>
          </div>
        </CardContent>
      </Card>

      {!scope.ready ? (
        <Card>
          <CardContent className="p-4 text-sm text-muted-foreground">
            {scope.selectionRequired
              ? "Select an authorized operating Branch in the workspace context to view discount analytics."
              : "Resolving your authorized Quote reporting scope…"}
          </CardContent>
        </Card>
      ) : report.isLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <Skeleton key={index} className="h-24 w-full" />
          ))}
        </div>
      ) : report.isError ? (
        <ErrorState
          title="Discount analytics unavailable"
          description={
            report.error instanceof Error
              ? report.error.message
              : "The discount report could not be loaded."
          }
          retry={{ label: "Retry", onClick: () => void report.refetch() }}
        />
      ) : data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {metricCards.map(([label, amount]) => (
              <Card key={label}>
                <CardContent className="p-4">
                  <div className="text-xs text-muted-foreground">{label}</div>
                  <div className="mt-2 text-xl font-semibold tabular-nums">
                    {formatMoney(amount, data.currency)}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
          <div className="text-xs text-muted-foreground">
            {data.concession_request_count} concession requests · {data.approved_concession_count} approved
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <Card>
              <CardContent className="p-4">
                <div className="text-xs text-muted-foreground">Quotes in report</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{data.quote_count}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {data.snapshot_count} immutable pricing snapshots
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4">
                <div className="text-xs text-muted-foreground">Configured price</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {formatMoney(data.configured_total, data.currency)}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4">
                <div className="text-xs text-muted-foreground">Selected price</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {formatMoney(data.selected_total, data.currency)}
                </div>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardContent className="space-y-3 p-5">
              <div>
                <div className="text-sm font-semibold">
                  By {dimensions.find((item) => item.value === data.group_by)?.label.toLowerCase()}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {data.from_date} to {data.to_date} · {data.currency} ·
                  {" "}{data.group_by === "TEAM"
                    ? "Team attribution uses the pricing actor's primary Team membership effective when the Quote pricing snapshot was captured; missing assignments are shown as Unassigned."
                    : "verified Quote snapshots only"}
                </p>
              </div>
              {data.groups.length === 0 ? (
                <div className="py-8 text-center text-sm text-muted-foreground">
                  No sent Quote pricing snapshots match this period and currency.
                </div>
              ) : (
                <div className="overflow-hidden rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{dimensions.find((item) => item.value === data.group_by)?.label}</TableHead>
                        <TableHead className="text-right">Quotes</TableHead>
                        <TableHead className="text-right">Basis value</TableHead>
                        <TableHead className="text-right">Configured</TableHead>
                        <TableHead className="text-right">Selected</TableHead>
                        <TableHead className="text-right">Net discount</TableHead>
                        <TableHead className="text-right">Overrides</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.groups.map((group) => (
                        <TableRow key={group.key}>
                          <TableCell className="font-medium">{group.label}</TableCell>
                          <TableCell className="text-right tabular-nums">{group.quote_count}</TableCell>
                          <TableCell className="text-right tabular-nums">
                            {formatMoney(group.list_total, data.currency)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {formatMoney(group.configured_total, data.currency)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {formatMoney(group.selected_total, data.currency)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {formatMoney(group.net_discount_amount, data.currency)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{group.override_count}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="border-dashed">
            <CardContent className="p-4 text-xs text-muted-foreground">
              Concession requests count each standalone line proposal and each package proposal once; package allocation rows are not counted separately. Requested and approved amounts are proposal values, while selected concessions require exact proposal-hash evidence in the sent Quote snapshot. Approved does not imply selected. This report is commercial discount analytics, not a margin or Finance report.
              Team grouping uses the pricing actor's effective-dated primary Team membership
              at Quote snapshot capture. Customer-segment grouping remains unavailable because
              no authoritative CRM segment model is present. Margin is unavailable without a
              verified cost basis. Quote status mix: {Object.entries(data.status_counts)
                .map(([status, count]) => `${status.toLowerCase()} ${count}`)
                .join(" · ") || "none"}.
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}
