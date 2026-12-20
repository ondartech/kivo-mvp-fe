# Ondar web application

This repository contains the Next.js frontend for Ondar. The historical repository name
and some legacy infrastructure or historical identifiers still use `kivo`; the canonical product identity is Ondar.

## Runtime contract

The production frontend runs as a Next.js standalone Node server:

- container port: `3000`
- liveness: `GET /health`
- readiness: `GET /ready`
- canonical backend API: `https://api.getondar.com`
- canonical app host: `https://app.getondar.com`
- organization vanity host: `https://{handle}.getondar.com`
- public invoice path: `/i/{token}`

`NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_MICROSOFT_AUTH_ENABLED` are **build-time public values**. They are compiled into the client bundle and must never contain secrets. Microsoft authentication defaults to disabled; only build the web image with `NEXT_PUBLIC_MICROSOFT_AUTH_ENABLED=true` after the matching backend environment has Microsoft auth enabled and its Entra credential is present in Key Vault.

## Local development

```bash
npm ci
NEXT_PUBLIC_API_URL=http://localhost:8000 npm run dev
```

The development server listens on port 3000 by default.

## Production build

```bash
npm ci
NEXT_PUBLIC_API_URL=https://api.getondar.com \
NEXT_PUBLIC_MICROSOFT_AUTH_ENABLED=false \
npm run build
```

`next.config.mjs` uses `output: "standalone"` so the resulting server can run without
shipping the full development dependency tree.

## Container image

```bash
docker build \
  --build-arg NEXT_PUBLIC_API_URL=https://api.getondar.com \
  --build-arg NEXT_PUBLIC_MICROSOFT_AUTH_ENABLED=false \
  -t ondar-web:local .
docker run --rm -p 3000:3000 ondar-web:local
```

The image runs as the non-root `nextjs` user. Runtime configuration must not attempt to
change `NEXT_PUBLIC_API_URL`; rebuild the image when that public build-time value changes.

## Organization vanity routing

FE-010 classifies browser hosts into apex, system, tenant, local, external, or unknown
Ondar hosts. A tenant hostname may expose its single-label handle to server-side
presentation code through internal request headers, but the handle is never an
authorization credential.

Stable browser URLs use an explicit `/app` namespace:

```text
https://app.getondar.com/app/dashboard
https://acme.getondar.com/app/dashboard
https://acme.getondar.com/app/customers
```

The middleware rewrites those paths internally onto the repository's existing App Router
surfaces such as `/dashboard` and `/customers`. The browser URL remains `/app/...`.

On tenant hosts, public capability paths are never rewritten:

```text
/i/{token}
/q/{token}
/accept/{token}
/pay/{token}
```

Only `/i/{token}` exists in the current frontend implementation; the other public
surfaces may be added by their owning product cards without changing hostname routing.

A browser hostname is presentation context, not tenant authorization. Authenticated data
access still uses backend JWT/membership enforcement and public document access still uses
opaque tokens. The frontend must never treat a hostname as proof of organization
membership.

Unknown deeper Ondar hosts such as `foo.bar.getondar.com` return 404 rather than being
guessed into a tenant context.

## Validation

Before merging frontend changes:

```bash
npm run lint
npm run typecheck
npm run test
npm run build
docker build --build-arg NEXT_PUBLIC_API_URL=https://api.getondar.com -t ondar-web:test .
```


## AUTH-RES browser login protection — actions before release

**The first-login / returning-user challenge flow is not release-certified.**
Backend admission and first-login challenge are both disabled by default
(`AUTH_ADMISSION_ENABLED=false`, `AUTH_CHALLENGE_ENABLED=false`).
Ordinary password authentication remains mandatory after a challenge.

### Actions for the product, QA and platform owners

- [ ] Restore GitHub Actions runners and certify frontend
  [returning-login PR #127](https://github.com/ondartech/kivo-mvp-fe/pull/127)
  and [first-login challenge PR #128](https://github.com/ondartech/kivo-mvp-fe/pull/128)
  with `npm ci`, `npm run lint`, `npm run typecheck`,
  `npm run test`, `npm run build` and a real container build.
- [ ] Test the login UI against staging API using
  `https://app.getondar.com` / `https://api.getondar.com` or
  environment-specific approved HTTPS equivalents. Verify
  credentialed browser CORS, `X-Ondar-Login-Proof` preflight,
  Secure HttpOnly host-only returning-user cookie, sign-in state and
  recoverable 429 / 503 error handling.
- [ ] Provision the managed Turnstile sitekey server-side configuration
  and an independently protected Siteverify secret on the backend,
  then test real challenge completion, expiry, wrong-email binding,
  single-use proof, widget errors, duplicate callbacks, and stale
  responses when the email changes.
- [ ] Verify keyboard, screen reader, mobile, reduced-connectivity
  and shared-NAT accessibility. Maintain a legitimate alternate sign-in
  or support pathway; do not rely on CAPTCHA as the only option.
- [ ] Coordinate staged flag enablement and abort/rollback plans
  with the backend README checklist and [AUTH-RES infra #45](https://github.com/ondartech/kivo-mvp-infra/issues/45).
  Test first-time and returning-user success and p95 under a permitted
  multi-IP simulated attack before production rollout.

This README is a release action list, **not a certification statement**.
Merging this code does not mean the Cloudflare challenge provider,
edge-origin isolation, Redis, or real-user SLA has passed validation.

## BFF-04 OAuth route activation contract

The BFF-04 source now mounts server-only OAuth routes:

- Initiation: `POST /api/bff/oauth/google/start` or `POST /api/bff/oauth/microsoft/start`
- Callback: `GET /api/bff/oauth/google/callback` or `GET /api/bff/oauth/microsoft/callback`

Initiation is a same-origin POST (for example, a browser form submission), not a top-level GET. The browser receives only the provider redirect; the PKCE verifier and Core credential pair remain server-side. Callback URLs registered with Google/Microsoft and configured in Core must exactly match the corresponding BFF callback URI.

The route composition is intentionally fail-closed. Until every required server-only variable is present and valid, the route returns a generic 503 and does not initiate OAuth. No Azure-specific secret store or managed identity is assumed.

Required server-only deployment inputs:

- `BFF_CORE_BASE_URL`: trusted HTTPS Core API origin (localhost HTTP may be used for local development).
- `BFF_GOOGLE_CALLBACK_URI`, `BFF_MICROSOFT_CALLBACK_URI`: exact absolute callback URLs, including the route path.
- `BFF_SESSION_LOOKUP_KEY`: base64url-encoded random key, at least 32 bytes.
- `BFF_CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID` and `BFF_CREDENTIAL_ENCRYPTION_KEY_<id>`: active AES-256 key ID and its 32-byte base64url key.
- `BFF_OAUTH_TRANSACTION_ENCRYPTION_ACTIVE_KEY_ID` and `BFF_OAUTH_TRANSACTION_ENCRYPTION_KEY_<id>`: active AES-256 key ID and its 32-byte base64url key.
- Optional previous-key rotation inputs: `BFF_CREDENTIAL_ENCRYPTION_PREVIOUS_KEY_ID` plus its matching key variable, and `BFF_OAUTH_TRANSACTION_ENCRYPTION_PREVIOUS_KEY_ID` plus its matching key variable.
- `BFF_WORKLOAD_ISSUER`, `BFF_WORKLOAD_AUDIENCE`, `BFF_WORKLOAD_SUBJECT`: exact workload identity claims registered and accepted by Core.
- `BFF_WORKLOAD_SIGNING_ALGORITHM`: `RS256` or `PS256`.
- `BFF_WORKLOAD_PRIVATE_KEY_PEM`: PEM-encoded RSA private key used by the server-side signer.

All values above are server-only. Never prefix them with `NEXT_PUBLIC_`, commit real values, or expose them in logs. Use independent random 32-byte keys for the two AES-256-GCM purposes. Keep old decryption keys configured only for the approved rotation window; remove them after all records encrypted with them have expired or been re-encrypted.

This route integration is source implementation only. It is not a claim that provider registration, Core workload trust, key custody, environment provisioning, runtime tests, or production activation have been completed.
