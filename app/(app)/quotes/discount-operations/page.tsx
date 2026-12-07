"use client";

import Link from "next/link";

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
import { useOperatingBranches } from "@/features/organization/api";
import {
  useDiscountOperations,
  type DiscountOperationItem,
} from "@/features/quotes/api";
import { resolveQuoteReadScope } from "@/features/quotes/branching";
import { useActiveBranchId } from "@/hooks/use-active-branch";
import { useActiveOrganizationId } from "@/hooks/use-active-organization";
import { formatMoney } from "@/lib/money";

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleString() : "No expiry recorded";
}

function QueueTable({
  title,
  description,
  rows,
  empty,
}: {
  title: string;
  description: string;
  rows: DiscountOperationItem[];
  empty: string;
}) {
  return (
    <Card>
      <CardContent className="space-y-3 p-5">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        </div>
        {rows.length === 0 ? (
          <div
            className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground"
          >
            {empty}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Concession</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Requested discount</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Expiry</TableHead>
                  <TableHead>Approval</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.record_id}>
                    <TableCell>
                      <div className="font-medium">
                        {row.record_type === "LINE_OVERRIDE" ? "Line override" : "Package concession"}
                      </div>
                      <div
                        className="max-w-44 truncate text-xs text-muted-foreground"
                        title={row.record_id}
                      >
                        {row.record_id}
                      </div>
                      {row.quote_id ? (
                        <div className="text-xs text-muted-foreground">Quote {row.quote_id}</div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <div>{row.status.replaceAll("_", " ")}</div>
                      {row.anomaly_code ? (
                        <div className="text-xs font-medium text-destructive">
                          {row.anomaly_code}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {formatMoney(row.requested_discount_amount, row.currency)}
                      {row.requested_discount_percent !== null ? (
                        <div className="text-xs text-muted-foreground">
                          {row.requested_discount_percent}%
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>{row.reason_code.replaceAll("_", " ")}</TableCell>
                    <TableCell>{formatDate(row.expires_at)}</TableCell>
                    <TableCell>
                      {row.approval_status?.replaceAll("_", " ") ?? "Not required"}
                      {row.approval_request_id ? (
                        <div
                          className="max-w-40 truncate text-xs text-muted-foreground"
                          title={row.approval_request_id}
                        >
                          {row.approval_request_id}
                        </div>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function DiscountOperationsPage() {
  const orgId = useActiveOrganizationId() ?? "";
  const activeBranchId = useActiveBranchId();
  const branchAccess = useOperatingBranches(orgId);
  const scope = resolveQuoteReadScope(branchAccess.data, activeBranchId);
  const report = useDiscountOperations(
    orgId,
    { branchId: scope.branchId, queueSize: 100 },
    scope.ready,
  );

  if (!orgId) {
    return (
      <EmptyState
        title="Organization context required"
        description="Select an organization workspace before viewing discount operations."
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Commercial operations"
        title="Discount operations"
        description={
          "Monitor concession approvals, expiry, rejected requests, policy validation conflicts and evidence inconsistencies."
        }
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" asChild>
              <Link href="/app/quotes/discount-analytics">Discount analytics</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href="/app/settings/discounts">Discount authority</Link>
            </Button>
          </div>
        }
      />

      {!scope.ready ? (
        <Card>
          <CardContent className="p-4 text-sm text-muted-foreground">
            {scope.selectionRequired
              ? "Select an authorized operating Branch in the workspace context to view discount operations."
              : "Resolving your authorized Quote reporting scope…"}
          </CardContent>
        </Card>
      ) : report.isLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {Array.from({ length: 5 }).map((_, index) => (
            <Skeleton key={index} className="h-24 w-full" />
          ))}
        </div>
      ) : report.isError ? (
        <ErrorState
          title="Discount operations unavailable"
          description={
            report.error instanceof Error
              ? report.error.message
              : "The operations queues could not be loaded."
          }
          retry={{ label: "Retry", onClick: () => void report.refetch() }}
        />
      ) : report.data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
            {[
              ["Pending approvals", report.data.pending_approval_count],
              ["Expired concessions", report.data.expired_concession_count],
              ["Rejected concessions", report.data.rejected_concession_count],
              ["Policy conflicts", report.data.policy_conflict_count],
              ["Integrity anomalies", report.data.integrity_anomaly_count],
            ].map(([label, value]) => (
              <Card key={label}>
                <CardContent className="p-4">
                  <div className="text-xs text-muted-foreground">{label}</div>
                  <div className="mt-2 text-2xl font-semibold tabular-nums">{value}</div>
                </CardContent>
              </Card>
            ))}
          </div>

          <div className="text-xs text-muted-foreground">
            {report.data.source_record_count} concession records · as of{" "}
            {formatDate(report.data.data_as_of)}
          </div>

          <QueueTable
            title="Pending approvals"
            description="Concessions awaiting their linked canonical ApprovalRequest decision."
            rows={report.data.pending_approvals}
            empty="No pending concession approvals in this scope."
          />
          <QueueTable
            title="Expired concessions"
            description={
              "Proposed, pending or approved concessions whose effective expiry has passed."
            }
            rows={report.data.expired_concessions}
            empty="No expired concessions in this scope."
          />
          <QueueTable
            title="Rejected concessions"
            description="Concession requests rejected by the governed approval process."
            rows={report.data.rejected_concessions}
            empty="No rejected concessions in this scope."
          />

          <Card>
            <CardContent className="space-y-3 p-5">
              <div>
                <h2 className="text-sm font-semibold">Discount authority policy conflicts</h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  Current draft policy versions whose latest validation is invalid or based on a stale policy
                  version.
                </p>
              </div>
              {report.data.policy_conflicts.length === 0 ? (
                <div
                  className="rounded-md border border-dashed px-4 py-6 text-center text-sm text-muted-foreground"
                >
                  No current invalid or stale discount-authority policy drafts.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Policy draft</TableHead>
                        <TableHead>Scope</TableHead>
                        <TableHead>Version</TableHead>
                        <TableHead>Validation</TableHead>
                        <TableHead>Updated</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {report.data.policy_conflicts.map((row) => (
                        <TableRow key={row.change_set_id}>
                          <TableCell>
                            <div className="font-medium">{row.title}</div>
                            <div className="max-w-48 truncate text-xs text-muted-foreground">
                              {row.change_set_id}
                            </div>
                          </TableCell>
                          <TableCell>{row.scope_type.replaceAll("_", " ")}</TableCell>
                          <TableCell>{row.version}</TableCell>
                          <TableCell>{row.validation_status.replaceAll("_", " ")}</TableCell>
                          <TableCell>{formatDate(row.updated_at)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>

          <QueueTable
            title="Evidence integrity anomalies"
            description={
              "State mismatches between concession records and their required approval/expiry evidence. These are control exceptions, not fraud findings."
            }
            rows={report.data.integrity_anomalies}
            empty="No concession approval or expiry evidence inconsistencies detected."
          />
        </>
      ) : null}
    </div>
  );
}
