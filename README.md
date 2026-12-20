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


## Browser BFF runtime configuration

The browser-facing BFF routes are mounted under `/api/bff`. They are Node.js,
force-dynamic routes and fail closed with a generic, non-cacheable 503 when the
server-only composition cannot be created.

Required runtime inputs:

- `BFF_CORE_BASE_URL`: HTTPS Core API origin (localhost HTTP is permitted only for local development).
- `BFF_GOOGLE_CALLBACK_URI` and `BFF_MICROSOFT_CALLBACK_URI`: exact HTTPS sign-in callback URLs registered with the identity providers and Core. The route paths are `/api/bff/oauth/google/callback` and `/api/bff/oauth/microsoft/callback`.
- `BFF_GOOGLE_LINK_CALLBACK_URI` and `BFF_MICROSOFT_LINK_CALLBACK_URI`: separate exact HTTPS account-link callback URLs registered with the identity providers. The route paths are `/api/bff/account-link/google/callback` and `/api/bff/account-link/microsoft/callback`. The Microsoft value must also exactly match Core `MICROSOFT_REDIRECT_URI`; Google link initiation passes its value to Core as `redirect_uri`. These two variables are required to activate their respective account-link routes; when absent, that provider fails closed without disabling other BFF routes.
- `BFF_ALLOWED_ORIGINS`: comma-separated exact browser origins, with no spaces or trailing slash (for example, `https://app.getondar.com`). Each origin is validated; wildcard origins are not accepted.
- `BFF_SESSION_LOOKUP_KEY` and `BFF_CSRF_KEY`: independently generated, canonical base64url-encoded random 32-byte keys.
- `BFF_CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID`, `BFF_CREDENTIAL_ENCRYPTION_KEY_<id>`, and optionally `BFF_CREDENTIAL_ENCRYPTION_PREVIOUS_KEY_ID` plus its corresponding key.
- `BFF_OAUTH_TRANSACTION_ENCRYPTION_ACTIVE_KEY_ID`, `BFF_OAUTH_TRANSACTION_ENCRYPTION_KEY_<id>`, and optionally `BFF_OAUTH_TRANSACTION_ENCRYPTION_PREVIOUS_KEY_ID` plus its corresponding key.
- `BFF_WORKLOAD_ISSUER`, `BFF_WORKLOAD_AUDIENCE`, `BFF_WORKLOAD_SUBJECT`, `BFF_WORKLOAD_SIGNING_ALGORITHM` (`RS256` or `PS256`), and `BFF_WORKLOAD_PRIVATE_KEY_PEM`.

All AES and lookup/CSRF keys must be independent. Keep every value server-side;
never use a `NEXT_PUBLIC_` prefix, commit secrets, or log key material. The
workload private key must be RSA with a modulus of at least 2048 bits. Key
rotation uses the active and optional previous key IDs for each protected key
ring; the session lookup and CSRF keys are separate single keys.

Mounted endpoints:

- `GET /api/bff/csrf`
- `GET|POST|PUT|PATCH|DELETE /api/bff/core/[...path]` (the proxy still enforces its generated-OpenAPI operation allowlist)
- `POST /api/bff/auth/login` (password and optional one-time admission proof; returns metadata only). The BFF forwards only the backend-signed `__Host-ondar-auth-res` admission cookie to Core and reissues the renewed cookie as a host-only HttpOnly cookie on the app origin.
- `POST /api/bff/auth/refresh`
- `POST /api/bff/auth/logout`
- `POST /api/bff/oauth/{google|microsoft}/start`
- `GET /api/bff/oauth/{google|microsoft}/callback`
- `POST /api/bff/account-link/{google|microsoft}/start`
- `GET /api/bff/account-link/{google|microsoft}/callback`
- `POST /api/bff/account-link/google/complete` (password re-authentication; OAuth code and PKCE verifier remain in the protected server transaction)
- `/app/settings/security` (connected sign-in methods, Google password confirmation and provider disconnection controls)

The authenticated app layout resolves the current principal through the server-only BFF `/auth/me` proxy and requires an active organization membership. The demo-only `org_demo` layout is removed; unauthenticated requests return to `/login`, and users without an active membership are sent to `/onboarding`.

`BFF_ALLOWED_ORIGINS` is an exact-origin allowlist. Tenant vanity origins are
not implicitly trusted; if browser BFF requests are served from tenant hosts,
their origin policy must be explicitly designed and validated before those
hosts are enabled. Google account linking completes only after the user re-enters their password on the authenticated application surface. The signed Google state is carried in the callback redirect fragment, then submitted in the bounded completion POST body rather than the settings-page request URL. The UI offers Google linking only when the account has a password method, because Core requires password re-authentication; password setup/reset UI is not included in this workstream. Microsoft account linking completes in the server callback. Both provider callbacks return to `/app/settings/security`; the application menu links to this security surface. Both flows retain and bind to the existing BFF session; neither callback creates a new login session. This source change does not provision keys, configure identity providers/Core redirect URIs or workload trust, or certify the runtime.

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
