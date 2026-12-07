"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { EmptyState, ErrorState } from "@/components/kivo/empty-state";
import { PageHeader } from "@/components/kivo/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useCreateDiscountAuthorityChangeSet,
  useDiscountAuthorityConfigurations,
  useDiscountAuthorityChangeSets,
  useEditDiscountAuthorityChangeSet,
  useValidateDiscountAuthorityChangeSet,
  useSimulateDiscountAuthorityChangeSet,
  type DiscountAuthorityConfiguration,
  type PolicyChangeSet,
  type PolicyValidation,
  type DiscountAuthoritySimulationScenario,
  type DiscountAuthoritySimulation,
} from "@/features/policies/api";
import { useActiveOrganizationId } from "@/hooks/use-active-organization";

const DEFAULT_CONFIGURATION: DiscountAuthorityConfiguration = {
  enabled: true,
  unmatched_action: "REQUIRE_APPROVAL",
  rules: [],
};

function pretty(value: unknown) {
  return JSON.stringify(value, null, 2);
}

export default function DiscountAuthoritySettingsPage() {
  const orgId = useActiveOrganizationId() ?? "";
  const configurations = useDiscountAuthorityConfigurations(orgId);
  const drafts = useDiscountAuthorityChangeSets(orgId);
  const activeConfiguration = useMemo(
    () => configurations.data?.data.find((item) => item.status === "ACTIVE") ?? null,
    [configurations.data?.data],
  );
  const [configurationText, setConfigurationText] = useState(
    pretty(DEFAULT_CONFIGURATION),
  );
  const [title, setTitle] = useState("Discount authority update");
  const [reason, setReason] = useState("");
  const [changeSet, setChangeSet] = useState<PolicyChangeSet | null>(null);
  const [validation, setValidation] = useState<PolicyValidation | null>(null);
  const [simulationText, setSimulationText] = useState(
    pretty([
      {
        scenario_id: "sales-rep-standard",
        label: "Sales rep requests an 8% concession",
        actor_user_id: "00000000-0000-0000-0000-000000000000",
        actor_roles: ["SALES_REP"],
        discount_percent: "8",
        discount_amount: "400",
        currency: "NGN",
        effective_at: "2026-12-07T10:00:00+00:00",
      },
    ]),
  );
  const [simulationResult, setSimulationResult] = useState<DiscountAuthoritySimulation | null>(null);
  const createChangeSet = useCreateDiscountAuthorityChangeSet(orgId);
  const editChangeSet = useEditDiscountAuthorityChangeSet(orgId, changeSet?.id ?? "");
  const validateChangeSet = useValidateDiscountAuthorityChangeSet(
    orgId,
    changeSet?.id ?? "",
  );
  const simulateChangeSet = useSimulateDiscountAuthorityChangeSet(
    orgId,
    changeSet?.id ?? "",
  );

  useEffect(() => {
    if (!changeSet && activeConfiguration) {
      setConfigurationText(pretty(activeConfiguration.configuration_json));
    }
  }, [activeConfiguration, changeSet]);

  if (!orgId) {
    return (
      <EmptyState
        title="Organization context required"
        description="Select an organization workspace before managing discount authority."
      />
    );
  }

  if (configurations.isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (configurations.isError) {
    return (
      <ErrorState
        title="Discount authority unavailable"
        description={
          configurations.error instanceof Error
            ? configurations.error.message
            : "The policy configuration could not be loaded."
        }
        retry={{ label: "Retry", onClick: () => void configurations.refetch() }}
      />
    );
  }

  const parseConfiguration = (): DiscountAuthorityConfiguration | null => {
    try {
      const parsed: unknown = JSON.parse(configurationText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Configuration must be a JSON object.");
      }
      return parsed as DiscountAuthorityConfiguration;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Invalid JSON configuration");
      return null;
    }
  };

  const saveDraft = async () => {
    if (reason.trim().length < 3) {
      toast.error("Provide a reason of at least three characters.");
      return;
    }
    const configuration = parseConfiguration();
    if (!configuration) return;

    try {
      if (changeSet) {
        const updated = await editChangeSet.mutateAsync({
          expected_version: changeSet.version,
          title,
          reason,
          configuration,
        });
        setChangeSet(updated);
      } else {
        const created = await createChangeSet.mutateAsync({
          title,
          reason,
          configuration,
        });
        setChangeSet(created);
      }
      setValidation(null);
      setSimulationResult(null);
      toast.success("Discount authority draft saved");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save policy draft");
    }
  };

  const resumeDraft = (changeSetId: string) => {
    const selected = drafts.data?.data.find((item) => item.id === changeSetId);
    if (!selected) {
      setChangeSet(null);
      setValidation(null);
      return;
    }
    const candidate = configurations.data?.data.find(
      (item) => item.id === selected.candidate_configuration_id,
    );
    if (!candidate) {
      toast.error("The draft configuration could not be loaded.");
      return;
    }
    setChangeSet(selected);
    setValidation(null);
    setSimulationResult(null);
    setTitle(selected.title);
    setReason(selected.reason);
    setConfigurationText(pretty(candidate.configuration_json));
  };

  const startNewDraft = () => {
    setChangeSet(null);
    setValidation(null);
    setSimulationResult(null);
    setTitle("Discount authority update");
    setReason("");
    setConfigurationText(pretty(activeConfiguration?.configuration_json ?? DEFAULT_CONFIGURATION));
  };

  const runSimulation = async () => {
    if (!changeSet) return;
    try {
      const scenarios = JSON.parse(simulationText) as DiscountAuthoritySimulationScenario[];
      if (!Array.isArray(scenarios) || scenarios.length === 0) {
        throw new Error("Provide at least one scenario in a JSON array.");
      }
      const result = await simulateChangeSet.mutateAsync({
        expected_version: changeSet.version,
        scenarios,
      });
      toast.success("Hypothetical scenarios evaluated");
      setSimulationResult(result);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Scenario simulation failed");
    }
  };

  const validateDraft = async () => {
    if (!changeSet) return;
    try {
      const result = await validateChangeSet.mutateAsync({
        expected_version: changeSet.version,
      });
      setValidation(result);
      if (result.status === "VALID") {
        toast.success("Policy draft passed semantic validation");
      } else {
        toast.error("Policy draft requires changes");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Policy validation failed");
    }
  };

  const saving = createChangeSet.isPending || editChangeSet.isPending;
  const active = activeConfiguration?.configuration_json ?? DEFAULT_CONFIGURATION;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Commercial governance"
        title="Discount authority"
        description="Configure which sellers may propose concessions, their permitted ceilings and when approval is mandatory."
      />

      <Card>
        <CardContent className="space-y-3 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold">Currently effective policy</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Organization scope · COMMERCIAL.DISCOUNT_AUTHORITY
              </p>
            </div>
            <Badge variant={active.enabled ? "success" : "warning"}>
              {active.enabled ? "Enabled" : "Disabled"}
            </Badge>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Active rules</div>
              <div className="mt-1 text-xl font-semibold tabular-nums">
                {active.rules.filter((rule) => rule.active).length}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Unmatched seller action</div>
              <div className="mt-1 font-semibold">
                {active.unmatched_action.replace(/_/g, " ").toLowerCase()}
              </div>
            </div>
            <div className="rounded-md border p-3">
              <div className="text-xs text-muted-foreground">Policy version</div>
              <div className="mt-1 font-semibold">
                {activeConfiguration ? `v${activeConfiguration.version}` : "Default"}
              </div>
            </div>
          </div>
          {activeConfiguration ? (
            <div className="text-xs text-muted-foreground">
              Effective from {activeConfiguration.effective_from ?? "activation default"}
              {" · "}Hash {activeConfiguration.configuration_hash.slice(0, 12)}…
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              No active tenant override exists. The fail-closed registered default is in effect.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <div className="text-sm font-semibold">Prepare a policy change</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Edit the typed discount_authority.v1 configuration. The server validates
              subject identity, selectors, unique priorities, currency-bound amount caps
              and effective windows.
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-64 flex-1 space-y-1 text-xs font-medium text-muted-foreground">
              Resume existing draft
              <select
                value={changeSet?.id ?? ""}
                onChange={(event) => event.target.value ? resumeDraft(event.target.value) : startNewDraft()}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
              >
                <option value="">Start a new draft</option>
                {(drafts.data?.data ?? []).map((draft) => (
                  <option key={draft.id} value={draft.id}>
                    {draft.title} · v{draft.version}
                  </option>
                ))}
              </select>
            </label>
            {changeSet ? (
              <Button size="sm" variant="outline" onClick={startNewDraft}>
                New draft
              </Button>
            ) : null}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-muted-foreground">
              Change title
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
                maxLength={200}
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-muted-foreground">
              Business reason
              <input
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm font-normal text-foreground"
                maxLength={2000}
                placeholder="Why is this authority change required?"
              />
            </label>
          </div>
          <label className="block space-y-1 text-xs font-medium text-muted-foreground">
            Policy configuration (JSON)
            <textarea
              value={configurationText}
              onChange={(event) => setConfigurationText(event.target.value)}
              spellCheck={false}
              rows={18}
              className="w-full rounded-md border bg-background p-3 font-mono text-xs leading-5 text-foreground"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button disabled={saving} onClick={() => void saveDraft()}>
              {saving ? "Saving…" : changeSet ? "Save draft" : "Create draft"}
            </Button>
            <Button
              variant="outline"
              disabled={!changeSet || validateChangeSet.isPending}
              onClick={() => void validateDraft()}
            >
              {validateChangeSet.isPending ? "Validating…" : "Validate draft"}
            </Button>
          </div>
          {changeSet ? (
            <div className="rounded-md border p-3 text-xs">
              <div className="font-medium">
                Draft {changeSet.id.slice(0, 8)} · version {changeSet.version}
              </div>
              <div className="mt-1 text-muted-foreground">
                {changeSet.title} · {changeSet.status} · candidate hash{" "}
                {changeSet.candidate_configuration_hash.slice(0, 12)}…
              </div>
            </div>
          ) : null}
          {validation ? (
            <div className="rounded-md border p-3">
              <div className="flex items-center gap-2">
                <Badge variant={validation.status === "VALID" ? "success" : "warning"}>
                  {validation.status}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  Validation evidence {validation.result_hash.slice(0, 12)}…
                </span>
              </div>
              {validation.diagnostics.length ? (
                <ul className="mt-3 space-y-2">
                  {validation.diagnostics.map((diagnostic, index) => (
                    <li key={`${diagnostic.code}-${index}`} className="text-xs">
                      <span className="font-semibold">{diagnostic.severity}</span>
                      {" · "}{diagnostic.code}
                      {" — "}{diagnostic.message}
                      {diagnostic.path ? <span className="text-muted-foreground"> ({diagnostic.path})</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground">
                  No validation diagnostics.
                </p>
              )}
            </div>
          ) : null}
          <div className="space-y-3 rounded-md border p-4">
            <div>
              <div className="text-sm font-semibold">Simulate seller scenarios</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Supply hypothetical actor and transaction facts. These scenarios
                are not runtime authorization facts and do not create approvals.
              </p>
            </div>
            <textarea
              value={simulationText}
              onChange={(event) => setSimulationText(event.target.value)}
              spellCheck={false}
              rows={12}
              className="w-full rounded-md border bg-background p-3 font-mono text-xs leading-5 text-foreground"
              aria-label="Discount authority simulation scenarios JSON"
            />
            <Button
              variant="outline"
              disabled={!changeSet || simulateChangeSet.isPending}
              onClick={() => void runSimulation()}
            >
              {simulateChangeSet.isPending ? "Simulating…" : "Run hypothetical scenarios"}
            </Button>
            {simulationResult ? (
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">
                  Candidate {simulationResult.candidate_configuration_hash.slice(0, 12)}… ·
                  hypothetical only
                </div>
                {simulationResult.results.map((result) => (
                  <div key={result.scenario_id} className="flex flex-wrap items-start justify-between gap-3 rounded-md border p-3">
                    <div>
                      <div className="text-sm font-medium">{result.label}</div>
                      <p className="mt-1 text-xs text-muted-foreground">{result.reason}</p>
                      {result.rule_id ? (
                        <div className="mt-1 text-xs text-muted-foreground">Matched rule: {result.rule_id}</div>
                      ) : null}
                    </div>
                    <Badge variant={
                      result.outcome === "AUTHORIZED"
                        ? "success"
                        : result.outcome === "DENIED"
                          ? "critical"
                          : "warning"
                    }>
                      {result.outcome.replace(/_/g, " ")}
                    </Badge>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
          <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
            Saving and validating does not activate this policy. Promotion remains
            subject to the platform's policy review, approval and promotion controls;
            this page does not provide a direct activation bypass.
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
