# IAM-04-042 — BFF-01 runtime and trust boundary

**Status:** Architecture contract / implementation gate  
**Date:** 2026-12-20  
**Scope:** Next.js tenant BFF, Core internal BFF APIs, runtime identity, secret custody, ingress/egress and durable-session dependencies.  
**Out of scope:** Azure resource provisioning, deployment, provider registration, production secrets, CI execution and database migration execution.

## 1. Architecture decision

The tenant-facing Next.js application is the browser-facing Backend-for-Frontend (BFF). Core remains the authority for identity, authorization, session lifecycle and durable BFF session state.

The BFF is a confidential server workload. It is not a browser credential broker and it is not a second identity authority.

- Browser-to-BFF: opaque __Host-ondar_session cookie only; HttpOnly, Secure, SameSite=Lax, Path=/, no Domain.
- BFF-to-Core: dedicated short-lived workload JWT in Authorization: Bearer; no browser cookie, browser Authorization header, tenant access token or refresh token is forwarded as workload identity.
- Core-to-database: Core owns PostgreSQL session and dispatch-admission persistence. The frontend repository must not connect directly to PostgreSQL.
- Core-to-provider: Core remains responsible for identity-provider token validation and identity-linking semantics.
- BFF credential custody: provider credentials are encrypted before durable storage. Core stores the encrypted envelope and must not receive plaintext provider credentials as durable session data.

No process-local, filesystem, browser-storage or in-memory fallback may replace a missing durable dependency.

## 2. Workload authentication contract

Core workload verification supports a bounded, explicitly configured RSA public-key ring selected by JOSE kid, while retaining a legacy single-pinned-key/no-kid compatibility profile. It validates:

- exact configured iss, aud and sub;
- token_use=bff_workload_access;
- configured RS256 or PS256 algorithm and a minimum 2048-bit RSA key;
- required exp and iat, maximum token age/lifetime and bounded clock skew;
- one canonical Authorization header and a bounded token size;
- a bounded, duplicate-free roles array;
- the endpoint-specific role selected by the Core dependency.

The frontend issuer currently creates a token with a single requested role and a default 120-second lifetime (configurable within 30–300 seconds). Core's configured maximum token age is currently bounded to 30–900 seconds.

The endpoint role catalogue currently used by the frontend is:

- bff.session.create
- bff.session.lookup
- bff.session.credentials.replace
- bff.session.touch
- bff.session.revoke
- bff.session.dispatch.admit
- bff.session.refresh.claim
- bff.session.refresh.release
- auth.refresh.for_bff

Each operation must request only its own role. Do not issue a broad role bundle to simplify client code.

### 2.1 Current limitations requiring closure

Core accepts BFF_WORKLOAD_PUBLIC_KEYS_JSON, a JSON object mapping one to eight key IDs ([A-Za-z0-9._-], 1–64 characters) to RSA public PEMs. In ring mode a known kid is mandatory. Missing/unknown IDs, malformed JSON/entries, duplicate IDs, invalid or undersized keys, oversized rings, and simultaneous ring plus legacy-key configuration fail closed. The frontend workload signer can emit a validated configured keyId. Keep active and retiring IDs in the Core ring during rotation; the signer emits only the active ID. Retire the old ID only after old signers and in-flight tokens are drained. Remote JWKS discovery remains intentionally absent.

The current workload JWT has no jti replay identifier and Core does not maintain a replay ledger. Short lifetime, TLS and workload private-key custody reduce exposure but do not provide one-time-token semantics. This is an explicit residual risk, not a claim of replay prevention.

Remote JWKS discovery is intentionally absent. Do not add implicit network key discovery. Key-ring configuration and code are now present in the stacked Core and frontend PRs; runtime provisioning and operational rotation/retirement certification remain outstanding.

## 3. Runtime identity and private-key custody

The BFF signing private key must be available only to the server runtime through a platform secret facility or a remote signing service. It must never be included in:

- NEXT_PUBLIC variables or client bundles;
- source control, build artifacts, logs, traces or error responses;
- browser cookies, local/session storage or client-visible API responses.

The signer abstraction must remain provider-neutral. Local PEM signing may be used for development only with non-production keys. Production signing should use an approved secret-management or remote cryptographic signing facility once the hosting platform is selected.

Core receives only the matching public key configuration. Private signing material is not provisioned to Core.

## 4. Key separation

Use independent key material for each cryptographic purpose:

| Purpose | Owner | Required property |
|---|---|---|
| BFF workload JWT signing | BFF runtime / signer | Asymmetric private key; Core has public verification key only |
| Credential-envelope encryption | BFF runtime | Authenticated encryption; key ID and rotation support |
| Browser-handle lookup | BFF runtime | Dedicated HMAC key; only keyed digest persisted |
| CSRF token protection | BFF runtime | Dedicated key, separate from session and workload keys |
| OAuth transaction protection | BFF runtime | Dedicated authenticated-encryption key ring |

No key may be reused across these purposes. Key IDs, activation windows, retirement and rollback procedures must be documented before production activation. Rotation must preserve the ability to decrypt or verify still-valid records without re-enabling retired signing authority.

## 5. Network and ingress boundary

The BFF runtime must be reachable only through the approved public application ingress. Core internal BFF routes must not be exposed as browser-facing routes.

Required controls before production:

1. TLS on every browser-to-BFF and BFF-to-Core hop; reject plaintext outside explicitly isolated local development.
2. Core ingress restricted to the approved BFF workload network path where the hosting platform supports it. Network location is defence-in-depth, never a substitute for workload JWT verification.
3. Exact configured Core origin; no user-controlled base URL, redirect following or arbitrary destination.
4. Egress policy limited to required Core and identity-provider endpoints. Provider redirects are browser navigation, not server-side arbitrary fetches.
5. Trusted proxy configuration explicitly enumerated. Do not trust arbitrary Forwarded or X-Forwarded-* values for scheme, host, client IP or origin decisions.
6. Host and origin validation at the BFF, with CSRF and Fetch Metadata checks on state-changing browser requests.
7. Request and response size/time limits, no-store on authentication/session responses, and redaction of credentials and OAuth artifacts from telemetry.
8. Rate limiting and abuse controls at ingress and application boundaries; never depend on per-process limits for a multi-replica deployment.

No Azure-specific service is assumed by this contract. The eventual hosting provider must demonstrate equivalent controls.

## 6. Durable session and dispatch boundary

Core owns the durable session record and the serialization point for:

- session creation and lookup;
- credential-generation compare-and-swap;
- refresh lease claim/release;
- activity renewal;
- revocation;
- final dispatch admission.

Admission, revocation, touch and credential replacement must serialize against the same durable session state. Core must use database time after acquiring the relevant lock. A dispatch is allowed only after durable admission commits; a queued retry must obtain a new admission.

A session-store outage, ambiguous mutation outcome, stale credential generation or unproven state must fail closed. No local cache may be treated as authoritative for revocation or dispatch admission.

The current Core source contains the session API/service/repository work in stacked draft PRs. The models are registered in SQLAlchemy metadata, but the BFF session tables still require a reviewed Alembic migration and PostgreSQL concurrency certification. Source presence is not schema readiness.

## 7. Runtime configuration contract

The BFF runtime requires explicit, server-only configuration for:

- canonical public application origin;
- canonical Core API origin;
- workload issuer, audience and subject;
- workload signing algorithm and signer/key reference;
- credential-envelope encryption key ring;
- browser-handle HMAC lookup key;
- CSRF protection key;
- OAuth transaction encryption key ring;
- Google and Microsoft callback URIs registered with the providers;
- allowed browser origins and trusted ingress/proxy configuration.

Core requires the matching workload issuer, audience, subject, algorithm and public verification key configuration, plus the BFF session repository and database connectivity.

Missing, malformed or inconsistent trust configuration must disable the affected internal routes or fail closed with sanitized errors. Do not add insecure defaults, development-key fallbacks in production, or silent process-local persistence.

## 8. Observability and incident response

Record security-relevant events without recording secrets:

- workload authentication success/failure category and operation role;
- session create, refresh lease, credential replacement, revocation and dispatch-admission outcomes;
- key identifier and key version metadata (never key material);
- configuration unavailable, signature failure, role denial and ambiguous database outcome;
- rate-limit and ingress rejection signals.

Never log JWTs, cookies, raw browser handles, refresh/access tokens, OAuth authorization codes, passwords, encrypted credential payloads or cryptographic exception details.

A compromised BFF signing key requires immediate rejection of that key at Core, BFF workload shutdown/credential revocation, review of sessions and audit evidence, and issuance of a replacement key under an approved overlap procedure. Because the current single-key profile has no kid rotation, the key-ring capability is a pre-production closure item.

## 9. Readiness gates

BFF-01 is not production-ready until all of the following are evidenced:

- [ ] Hosting/runtime selected and server-only secret custody demonstrated.
- [ ] Workload key lifecycle, rotation and emergency revocation procedure accepted.
- [ ] Key separation and production key references provisioned.
- [ ] Ingress, trusted proxy, TLS and egress policies configured and reviewed.
- [ ] Exact origins, issuer, audience, subject, algorithm and callback registrations reconciled across BFF and Core.
- [ ] Core BFF routes remain inaccessible without valid endpoint-scoped workload authentication.
- [ ] Alembic migration reviewed and applied in a controlled non-production database.
- [ ] PostgreSQL 16 tests demonstrate concurrent admission/revocation/refresh/credential-CAS semantics across independent processes.
- [ ] Multi-replica deployment proves atomic one-winner replay claims across Core replicas.
- [ ] Redis primary failover, replica lag, persistence and recovery behavior are tested; replay-authority durability assumptions are approved.
- [ ] Replay-authority outage and timeout tests prove fail-closed behavior without an in-process fallback.
- [ ] Security telemetry, alerting, incident response and key-compromise runbook reviewed.
- [ ] Type-check, lint, unit, integration and deployment certification completed in the approved environment.

## 10. Current implementation status

This document records the architecture contract and known gaps; it does not claim deployment or certification.

- Frontend BFF-06 source: account-link API handlers, browser API methods and settings UI are present on the open draft branch.
- Core workload authentication, bounded kid-selected key ring and endpoint-scoped role dependencies: source present in stacked open draft PRs.
- Frontend workload token provider supports validated keyId emission; runtime key provisioning and rotation are not yet operationally certified.
- Core BFF session service and PostgreSQL repository: source present in stacked open draft PRs.
- Alembic migration for BFF session/admission tables: not present in the reviewed branch.
- Production key provisioning, hosting, ingress/egress, provider registration and Azure setup: not performed.
- Tests are authored in the relevant branches but have not been executed as part of this work.
- No branch history rewrite, merge, deployment or database migration is included.


## BFF workload verification key-ring implementation update (2026-12-20)

Source implementation is now present in the stacked Core workload-auth PR #3332 and frontend BFF-06 PR #142:

- Core accepts BFF_WORKLOAD_PUBLIC_KEYS_JSON, a JSON object mapping bounded key IDs ([A-Za-z0-9._-], 1–64 characters) to RSA public PEMs. Maximum eight keys and 128 KiB configuration payload.
- Core requires a known kid in ring mode. Unknown or missing IDs are rejected. Legacy BFF_WORKLOAD_PUBLIC_KEY_PEM remains supported only without kid; configuring both modes is rejected as ambiguous.
- Every configured key is parsed as RSA and must be at least 2048 bits. Duplicate IDs, malformed JSON/entries, oversized rings and invalid key material fail closed.
- Frontend workload-token issuance accepts an optional validated keyId and emits it as JOSE kid.
- Rotation overlap is achieved by retaining active and retiring key IDs in Core's ring while the BFF signer emits only the active ID. Removal of the retiring ID is an explicit operator action after old signers/tokens are drained.

Validation status: regression tests have been authored for active-key acceptance, retiring-key overlap, missing/unknown IDs, legacy compatibility, ambiguous configuration, malformed ring failure and frontend kid emission/validation. Tests have NOT been executed. This is source implementation, not operational key provisioning or rotation certification.

The distributed jti replay fence is now implemented in source. Operational Redis provisioning, dedicated replay-key provisioning, multi-replica concurrency certification and failure-mode tests remain outstanding.


## BFF workload replay protection implementation update (2026-12-20)

Source changes are included in Core PR #3332 and frontend PR #142:

- The frontend signer generates a fresh cryptographically random UUID jti for every workload JWT.
- Core requires jti, validates its canonical UUID form, and claims it only after signature, trust-claim, timestamp, role and key-selection validation.
- Core uses Redis SET NX EX with an HMAC-SHA-256 digest of the jti. Raw token IDs are not stored. The HMAC key is purpose-specific (BFF_WORKLOAD_REPLAY_HMAC_KEY) and must be at least 32 characters.
- Replay-key expiry is calculated from JWT exp plus the same 30-second leeway used by signature validation. The replay key uses a dedicated Redis Cluster hash tag and the existing Redis admission connection/transport policy.
- A duplicate claim is rejected with 401. Missing replay configuration or Redis failure returns a non-cacheable 503; no local fallback is permitted.

Regression tests are authored for unique jti issuance, replay rejection, Redis failure, HMAC-only key storage, expiry TTL and duplicate SET NX outcomes. Tests have NOT been executed. Redis and replay-key provisioning, multi-replica concurrency certification and operational readiness remain outstanding.


## BFF runtime configuration and replay-authority readiness (IAM-04-045)

Core Settings now validate the BFF workload profile at application startup when BFF_WORKLOAD_AUTH_ENABLED is true:

- Exact issuer, audience and workload subject are required.
- Exactly one verification-key mode is required: legacy pinned PEM or bounded JSON key ring.
- Key-ring JSON shape, duplicate IDs, entry count, identifier syntax and payload size are checked at startup.
- Every configured public key is parsed at startup and must be RSA >= 2048 bits.
- The dedicated replay HMAC key must be present and at least 32 characters.
- The shared Redis URL must be configured; production requires rediss://.
- Invalid enabled profiles fail application startup rather than waiting for the first BFF request to discover the configuration defect.

The Redis SET NX EX operation is atomic on the active Redis primary and provides a single winner for concurrent claims sent to that authority. This is the multi-replica concurrency property covered by the new regression test. It does not, by itself, prove that an acknowledged write survives asynchronous Redis replication and primary failover. A failover that loses an unreplicated write could permit a replay after promotion. We must not describe this control as failover-durable exactly-once enforcement until the actual Redis topology, persistence, replication guarantees and failover behavior are certified. Production activation requires an explicit risk decision and failure testing; no Redis topology is assumed to exist yet.

IAM-04-045 tests are authored for startup profile completeness, TLS Redis in production, valid/invalid key-ring shape, and a concurrent 32-caller replay race with exactly one winner. Tests remain NOT EXECUTED. No Redis infrastructure has been provisioned.


### Replay HMAC-key rotation constraint

The replay HMAC key is a single active secret in the current implementation. Changing it while workload JWTs signed under the old replay key remain valid would derive different Redis keys for the same jti and could reopen a replay window. Until versioned overlapping replay-key support exists, rotation must use a controlled BFF authentication drain:

1. Disable BFF workload authentication at Core and stop issuing workload tokens.
2. Confirm all BFF instances have stopped issuing requests and old workload tokens cannot be presented through an active route.
3. Wait at least the configured maximum workload-token lifetime (900 seconds) plus the verifier's 30-second leeway: 930 seconds.
4. Update BFF_WORKLOAD_REPLAY_HMAC_KEY in the approved secret store and restart/reload Core consistently.
5. Re-enable workload authentication only after all Core replicas report the same configuration and Redis replay authority is healthy.

This is a security maintenance window, not zero-downtime rotation. Do not rotate this key live under the current single-key implementation. A versioned replay-key ring with atomic multi-key claims would be a separate implementation increment.


## IAM-04-046 — Redis replay-authority resilience contract

### Security invariant

The replay store is a security authority. Core may authenticate a workload JWT only after Redis has confirmed a successful atomic SET NX EX claim. Redis timeout, connection failure, pool exhaustion, malformed response, script/command error or ambiguous command outcome must fail closed with the existing non-cacheable 503 response. A timeout is ambiguous: the SET may have committed even if its response was lost. Core must not retry the same claim in a way that could reinterpret an uncertain outcome as a fresh authorization decision. A caller may retry the HTTP request only with a newly issued workload JWT and a fresh jti, subject to the operation's independent idempotency contract.

### Redis deployment requirements before activation

The production Redis service must be selected and certified before workload authentication is enabled. No particular cloud provider or Azure resource is assumed.

1. **Isolation and access**
   - Use a dedicated Redis deployment for authentication security state, or an equivalently isolated service boundary with separate credentials, ACLs, network policy, capacity and operational ownership.
   - Require TLS in transit, authenticated ACL users, least-privilege commands/key patterns, private network reachability and managed secret rotation.
   - Do not expose Redis publicly. Restrict access to approved Core workloads and operator break-glass paths.
   - Keep the BFF replay key namespace distinct from other admission namespaces and use the existing fixed Redis Cluster hash tag for each atomic key operation.

2. **Data and eviction policy**
   - Configure maxmemory-policy noeviction. Evicting a live replay key can reopen acceptance of a still-valid JWT.
   - Set memory headroom and alert before capacity pressure. OOM, write rejection and pool exhaustion are authentication-authority failures, not permission to fall back locally.
   - Enable persistence and replication according to the selected service's supported durability model. Persistence configuration alone is not proof that acknowledged replay claims survive failover.
   - Capacity-plan for peak workload JWT issuance rate multiplied by the maximum 930-second replay retention, with headroom for key overhead, concurrent bursts and other explicitly approved admission data.

3. **Consistency and failover**
   - The required security target is RPO=0 for acknowledged replay claims during an automatic failover if the service is to be described as failover-durable. A Redis primary/replica deployment with asynchronous replication must not be assumed to meet this target.
   - Redis SET NX gives atomicity on the primary receiving the command. Replication acknowledgements or persistence settings must not be represented as linearizable failover durability without provider-specific evidence and destructive failover tests.
   - If the selected service cannot prove RPO=0, classify failover as a replay-authority discontinuity. Keep BFF workload authentication unavailable after the failover until the old token population is certainly expired: stop all workload-token issuance, establish the last possible issuance time, then wait at least 930 seconds before restoring BFF workload authentication. If issuance cannot be stopped or the time boundary cannot be established, do not automatically restore authentication; require security operator reconciliation.
   - A failover event must invalidate readiness for BFF workload authentication until the continuity gate above has been satisfied. This requires an explicit deployment/orchestration integration; the current source does not yet implement a failover signal or readiness gate.

4. **Availability and recovery**
   - Maintain at least two independent failure domains where the chosen service supports them, but do not trade consistency for availability on the replay path.
   - Use bounded connection and command timeouts. Current client configuration uses 250 ms connect timeout, 350 ms socket timeout and a 12-connection per-process pool. Validate these against measured latency and peak concurrency; do not increase limits without load and queueing evidence.
   - Recovery must verify service health, ACL/TLS, write capacity, namespace correctness and Core replica configuration before re-enabling workload authentication.
   - Do not flush replay namespaces during ordinary recovery. Do not manually delete live replay keys to clear incidents.
   - Redis restart or failover must not trigger a process-local replay cache fallback.

### Operational telemetry

Emit aggregate, low-cardinality telemetry only. Never log raw JWTs, jti values, HMAC digests, Redis URLs, credentials or full exception text.

Required metrics/events:
- bff_workload_replay_claim_total{outcome="claimed|replayed|unavailable"}.
- bff_workload_replay_authority_latency_seconds histogram.
- bff_workload_replay_authority_pool_exhausted_total.
- bff_workload_replay_authority_timeout_total.
- bff_workload_replay_authority_failover_total from the selected Redis service's trusted control-plane signal.
- bff_workload_auth_readiness{state="ready|blocked"}.
- Alerts for sustained 503/unavailable outcomes, latency saturation, pool exhaustion, memory pressure, evictions (any eviction is a security incident), replication/failover events and readiness blocks.

Metrics are requirements, not claims of current implementation. The existing verifier returns generic 503 on replay-authority unavailability; dedicated metrics and the failover readiness integration are not yet implemented.

### Failure-mode acceptance matrix

| Scenario | Required Core behavior | Recovery |
|---|---|---|
| Redis unavailable before SET | 503, no local fallback | Restore Redis, verify health |
| SET response timeout / outcome unknown | 503; treat claim outcome as unknown; do not retry same jti | Client obtains a fresh workload JWT; operation idempotency remains authoritative |
| Pool exhausted / connection limit reached | 503, bounded resource use | Restore capacity; investigate saturation |
| Redis returns malformed/unsupported result | 503; do not infer success | Investigate service/client compatibility |
| Primary failover with proven RPO=0 | Continue only after service health and continuity evidence | Operator/platform confirmation |
| Primary failover without proven RPO=0 | Block BFF workload auth; stop token issuance; wait 930 seconds from last possible issuance | Security operator authorizes restoration |
| Any live replay-key eviction | Treat as security incident; block BFF workload auth | Incident response and token drain |
| Replay HMAC mismatch across Core replicas | Fail closed; do not permit mixed trust state | Align configuration, then re-enable |

### Implementation status and next engineering gates

Implemented in source during IAM-04-046:
- Clamp replay-key TTL to one second at the final accepted expiry/leeway boundary, preventing a valid token at that exact boundary from being misclassified as replay-authority unavailable.
- Preserve the 960-second upper TTL bound.

Tests authored:
- One-second fence at the accepted expiry/leeway boundary.
- Rejection of an excessive replay TTL.
- Existing 32-caller one-winner concurrency test remains in the suite.

Not implemented or certified:
- Redis deployment/provisioning, noeviction and capacity configuration.
- RPO=0 proof or destructive failover tests.
- Failover signal ingestion and BFF workload-auth readiness gate.
- Dedicated telemetry and alerts.
- Load tests for pool sizing/timeouts and memory capacity.
- Operational runbook execution and security sign-off.

No Redis infrastructure, Azure resources, deployment, migration, merge or test execution is claimed.


## IAM-04-047 — Fail-closed replay recovery gate

Core now exposes an explicit operator-controlled recovery block for BFF workload authentication:

- Setting: BFF_WORKLOAD_AUTH_RECOVERY_BLOCKED (boolean, default false).
- When true and BFF workload authentication is enabled, require_bff_workload rejects requests before parsing or accepting a JWT, returning non-cacheable 503 WORKLOAD_AUTH_RECOVERY_BLOCKED with Retry-After 30.
- The /ready probe reports HTTP 503 and bff_workload_auth=blocked with reason replay_authority_recovery_required when the block is active. Database health remains independently reported.
- /health remains a liveness probe and is not coupled to the security gate.
- The setting is evaluated from the Core Settings instance; changing it requires the deployment's approved configuration refresh/restart procedure. No public HTTP endpoint can clear the gate.

### Operator recovery procedure

1. On detection of a Redis primary failover where acknowledged replay-claim continuity is not proven, set BFF_WORKLOAD_AUTH_RECOVERY_BLOCKED=true on every Core replica using the trusted deployment configuration channel. Keep the block enabled while the recovery decision is unresolved.
2. Stop BFF workload-token issuance and verify all issuers are drained.
3. Establish and record the last possible token issuance time from trusted BFF operational evidence.
4. If RPO=0 continuity cannot be proven, keep the block in place for at least 930 seconds after the last possible issuance. If the last issuance time is unknown, do not clear the block.
5. Confirm Redis health, ACL/TLS, capacity/noeviction policy, namespace consistency and Core replica configuration.
6. An authorized security operator reviews the failover evidence and approves restoration. Set BFF_WORKLOAD_AUTH_RECOVERY_BLOCKED=false consistently across Core replicas through the trusted deployment configuration channel.
7. Verify /ready reports bff_workload_auth=ready and conduct a controlled authentication smoke test with a newly issued workload JWT.

This is an operator-enforced safety latch, not an automatic failover detector. The current implementation does not ingest Redis control-plane events, persist a failover incident, or independently enforce the 930-second timer. Deployment automation and the trusted Redis provider signal remain necessary to make blocking automatic and tamper-resistant. Until that integration is delivered, the organization must not claim automatic failover-aware recovery.

Tests authored for: request rejection while blocked, disabled-profile precedence, and /ready returning 503 while DB is healthy but workload authentication is blocked. Tests have NOT been executed.

## IAM-04-048 — Trusted replay-authority discontinuity signal contract

### Scope and implementation boundary

The Core recovery gate from IAM-04-047 is the enforcement latch. This increment defines the trusted event and durable recovery protocol that must drive that latch. It does not claim a live Redis-provider integration: the deployment platform and Redis service are not yet provisioned, and no provider event source or authenticated delivery identity can currently be verified.

The signal path must be independent of the Redis replay authority it protects. It must not use the affected Redis instance for event deduplication, incident persistence, or recovery-state reads.

### Event contract

A replay-authority discontinuity event is a signed, bounded, schema-versioned message with:

| Field | Requirement |
|---|---|
| event_id | Canonical UUID; globally unique per source event |
| event_type | REDIS_FAILOVER, REPLICATION_CONTINUITY_LOST, REPLAY_KEY_EVICTION, AUTHORITY_DATA_LOSS, or AUTHORITY_HEALTH_UNKNOWN |
| event_version | Integer schema version; initially 1 |
| source_id | Registered Redis service/cluster identity |
| occurred_at | UTC timestamp with explicit timezone |
| observed_at | UTC timestamp with explicit timezone |
| continuity | PROVEN_RPO_ZERO, NOT_PROVEN, or LOST |
| provider_event_ref | Bounded provider event reference; no secrets |
| evidence_digest | SHA-256 digest of the provider evidence bundle |
| signature | HMAC-SHA-256 over the canonical event envelope, using a dedicated event-ingress key |

The ingress must reject unknown schema versions, unknown source IDs, invalid signatures, stale/future timestamps outside configured skew, oversized bodies, malformed identifiers, and duplicate event IDs. Event signatures must use constant-time comparison. Key material must be separate from workload JWT signing, replay-key HMAC, tenant JWT, and control-plane bootstrap secrets. No event payload may carry credentials or raw Redis key values.

### State machine

The durable recovery authority must represent these states:

- READY — no unresolved replay-authority incident.
- BLOCKED — a discontinuity event has been accepted; workload authentication is denied.
- DRAINING — token issuance is stopped and the last possible issuance boundary is being established.
- WAITING — RPO=0 continuity is not proven; the minimum 930-second drain interval has not elapsed.
- RECONCILIATION_REQUIRED — the boundary or evidence is incomplete, conflicting, or unknown.
- RESTORE_APPROVAL_REQUIRED — the wait has elapsed and evidence is ready for operator review.
- RESTORED — an authorized operator approved restoration and the recovery gate has been cleared.

Any new discontinuity event from any non-terminal state returns the incident to BLOCKED and starts a new recovery evaluation. Duplicate delivery of the same event is idempotent and must not create a second incident or move the state backwards.

### Durable incident record

The authoritative database record must include incident UUID, event ID, source ID, event type, continuity classification, event/observation timestamps, evidence digest/reference, first accepted timestamp, last possible token issuance timestamp (nullable until established), not-before restoration timestamp (nullable until established), state, state version, operator decision identity, decision timestamp, decision rationale, and immutable audit correlation identifiers.

Event receipt and BLOCKED state transition must commit atomically before the ingress acknowledges the event. If durable persistence is unavailable, return failure and keep the process-local recovery latch blocked; do not acknowledge or continue authentication as ready. On process startup, the service must load the durable state before advertising BFF workload-auth readiness. A database read failure must leave workload authentication blocked.

### Signal transport and replica convergence

The event receiver must authenticate a dedicated provider identity over TLS and verify the signed envelope. Network source allowlisting is defense in depth, not authentication. Delivery must be retried until acknowledged. Each Core replica must converge on the durable recovery state through a trusted, bounded-latency mechanism; an individual replica must never clear its local block merely because its own process restarted or its Redis connection recovered.

The current Core /ready check and static configuration latch are not a replica-convergence protocol. Production activation requires a durable state reader plus a tested distribution/refresh mechanism with a maximum stale-state bound. If a replica cannot prove that its recovery-state view is current, it must report not-ready and reject BFF workload authentication.

### Restoration authorization

A provider event cannot clear a recovery incident. Restoration requires:
1. Verified source/cluster identity and evidence of current replay-authority health.
2. Confirmed token-issuer drain and last possible issuance boundary.
3. For NOT_PROVEN or LOST continuity, expiry of the full 930-second interval after that boundary.
4. Evidence that all Core replicas observe the same incident/state version.
5. A separate authorized security-operator decision with strong authentication, reason code, bounded justification and immutable audit record.
6. A compare-and-swap state transition against the incident state version. Concurrent or stale approvals must fail.

If the last possible issuance time is unknown, state remains RECONCILIATION_REQUIRED. No timer may be inferred from event receipt time as a substitute for the actual issuance boundary.

### Acceptance criteria

- Valid signed discontinuity event atomically creates/updates durable incident and blocks workload authentication.
- Invalid, replayed, stale, malformed or unregistered-source events are rejected without state mutation.
- Duplicate event delivery is idempotent.
- DB failure, stale replica state, event-source outage and unknown continuity all fail closed.
- A provider event cannot restore authentication.
- The 930-second interval is calculated from the recorded last possible issuance boundary, not from event receipt.
- Concurrent operator approvals are serialized by state-version compare-and-swap.
- All transitions are auditable without storing secrets or raw replay identifiers.

### Deployment dependency

The provider-specific event adapter, independent durable state store, replica-convergence mechanism, operator approval identity, and destructive failover/replay tests remain unimplemented. The Azure environment has not been provisioned. Until these dependencies are delivered and certified, the operator-controlled configuration latch remains the only available recovery control and automatic failover-aware readiness must not be claimed.
