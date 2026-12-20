"use client";

import * as React from "react";
import { useRouter } from "next/navigation";

import { PageHeader } from "@/components/kivo/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import {
  AuthApiError,
  listAuthMethods,
  startGoogleAccountLink,
  linkGoogleAccount,
  startMicrosoftAccountLink,
  logout,
  unlinkGoogleAccount,
  unlinkMicrosoftAccount,
  type AuthMethod,
} from "@/features/auth/api";

type Provider = "google" | "microsoft";

function providerLabel(provider: Provider): string {
  return provider === "google" ? "Google" : "Microsoft";
}

export default function SecuritySettingsPage() {
  const router = useRouter();
  const [methods, setMethods] = React.useState<AuthMethod[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState<Provider | "google-complete" | null>(null);
  const [password, setPassword] = React.useState("");
  const [googleState, setGoogleState] = React.useState<string | null>(null);
  const [googlePasswordRequired, setGooglePasswordRequired] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [freshAuthRequired, setFreshAuthRequired] = React.useState(false);
  const [signOutBusy, setSignOutBusy] = React.useState(false);

  const refreshMethods = React.useCallback(async () => {
    const result = await listAuthMethods();
    setMethods(result.methods ?? []);
  }, []);

  React.useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const result = await listAuthMethods();
        if (active) setMethods(result.methods ?? []);
      } catch {
        if (active) setError("Authentication methods could not be loaded. Refresh the page to try again.");
      } finally {
        if (active) setLoading(false);
      }
    })();

    const params = new URLSearchParams(window.location.search);
    const provider = params.get("account_link");
    const status = params.get("status");
    const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const state = fragment.get("state");
    if (provider === "google" && status === "password_required" && state) {
      setGoogleState(state);
      setGooglePasswordRequired(true);
      setNotice("Google authorized the connection. Confirm your Ondar password to finish linking.");
    } else if (provider === "google" && status === "linked") {
      setNotice("Google account linked successfully.");
    } else if (provider === "microsoft" && status === "linked") {
      setNotice("Microsoft account linked successfully.");
    } else if (provider && status === "failed") {
      setError(provider === "microsoft"
        ? "Microsoft account linking failed. Check your account and try again."
        : "Google account linking failed. Start the connection again.");
    } else if (provider && status === "expired") {
      setError("The account-link request expired or was not completed. Start again.");
    }

    if (params.has("account_link") || window.location.hash) {
      const query = params.toString();
      window.history.replaceState({}, "", query ? `${window.location.pathname}?${query}` : window.location.pathname);
    }

    return () => { active = false; };
  }, []);

  const beginLink = async (provider: Provider) => {
    setError(null);
    setNotice(null);
    setBusy(provider);
    try {
      const result = provider === "google"
        ? await startGoogleAccountLink()
        : await startMicrosoftAccountLink();
      const target = new URL(result.authorization_url, window.location.origin);
      const expectedHost = provider === "google"
        ? "accounts.google.com"
        : "login.microsoftonline.com";
      const expectedPath = provider === "google"
        ? "/o/oauth2/v2/auth"
        : "/common/oauth2/v2.0/authorize";
      if (
        target.protocol !== "https:" ||
        target.hostname !== expectedHost ||
        target.port ||
        target.username ||
        target.password ||
        target.pathname !== expectedPath ||
        target.hash
      ) {
        throw new Error("The identity provider returned an invalid authorization destination.");
      }
      window.location.assign(target.toString());
    } catch (cause) {
      const apiError = cause instanceof AuthApiError ? cause : null;
      if (apiError?.code === "FRESH_AUTH_REQUIRED") {
        setFreshAuthRequired(true);
        setError("Microsoft requires a recent sign-in. Sign out, then sign back in with your password or another linked method before retrying.");
      } else {
        setError(cause instanceof Error ? cause.message : `Could not start ${providerLabel(provider)} linking.`);
      }
      setBusy(null);
    }
  };

  const completeGoogle = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!googleState) return;
    setError(null);
    setBusy("google-complete");
    try {
      await linkGoogleAccount({ password, state: googleState });
      setPassword("");
      setGoogleState(null);
      setGooglePasswordRequired(false);
      setNotice("Google account linked successfully.");
      router.replace("/app/settings/security?account_link=google&status=linked");
      try { await refreshMethods(); } catch {
        setError("Google was linked, but the sign-in method list could not refresh. Reload this page to confirm.");
      }
    } catch (cause) {
      const apiError = cause instanceof AuthApiError ? cause : null;
      if (apiError?.code === "INVALID_CREDENTIALS") {
        setError("That password was not accepted. Check it and try again.");
      } else {
        setError(cause instanceof Error ? cause.message : "Google account linking could not be completed.");
        if (apiError?.code === "LINK_TRANSACTION_INVALID" || apiError?.code === "OAUTH_STATE_INVALID") {
          setGoogleState(null);
          setGooglePasswordRequired(false);
        }
      }
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (provider: Provider) => {
    const label = providerLabel(provider);
    if (!window.confirm(`Disconnect your ${label} sign-in method?`)) return;
    setError(null);
    setNotice(null);
    setBusy(provider);
    try {
      if (provider === "google") await unlinkGoogleAccount();
      else await unlinkMicrosoftAccount();
      setNotice(`${label} sign-in method disconnected.`);
      try { await refreshMethods(); } catch {
        setError(`${label} was disconnected, but the sign-in method list could not refresh. Reload this page to confirm.`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not disconnect ${label}.`);
    } finally {
      setBusy(null);
    }
  };

  const methodFor = (method: AuthMethod["method"]) => methods.find((item) => item.method === method);
  const passwordMethod = methodFor("PASSWORD");
  const google = methodFor("GOOGLE");
  const microsoft = methodFor("MICROSOFT");

  return (
    <div className="max-w-[880px] space-y-6">
      <PageHeader
        title="Security & sign-in"
        description="Manage the authentication methods connected to your Ondar account."
      />

      {notice && <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900" role="status">{notice}</p>}
      {error && <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">{error}</p>}
      {freshAuthRequired && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border p-3">
          <p className="text-sm">A fresh Ondar session is required before Microsoft can be connected.</p>
          <Button type="button" variant="outline" size="sm" loading={signOutBusy} onClick={async () => {
            setSignOutBusy(true);
            try {
              await logout();
              window.location.assign("/login");
            } catch {
              setError("Could not sign out securely. Please retry.");
              setSignOutBusy(false);
            }
          }}>
            Sign out and sign in again
          </Button>
        </div>
      )}

      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <h2 className="font-semibold">Sign-in methods</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Connect an identity provider as an additional way to sign in. Linking does not replace your current Ondar session.
            </p>
          </div>

          {loading ? (
            <p className="text-sm text-muted-foreground">Loading authentication methods…</p>
          ) : (
            <div className="divide-y rounded-lg border">
              <ProviderRow
                name="Password"
                description="Your Ondar password"
                connected={Boolean(methodFor("PASSWORD")?.connected)}
                identifier={methodFor("PASSWORD")?.identifier}
                busy={false}
              />
              <ProviderRow
                name="Google"
                description={!passwordMethod?.connected
                  ? "An Ondar password is required before Google can be linked."
                  : google?.identifier || "Use your Google identity"}
                connected={Boolean(google?.connected)}
                identifier={google?.identifier}
                busy={busy === "google"}
                onConnect={passwordMethod?.connected ? () => void beginLink("google") : undefined}
                onDisconnect={google?.can_disconnect ? () => void disconnect("google") : undefined}
              />
              <ProviderRow
                name="Microsoft"
                description={microsoft?.identifier || "Use your Microsoft identity"}
                connected={Boolean(microsoft?.connected)}
                identifier={microsoft?.identifier}
                busy={busy === "microsoft"}
                onConnect={() => void beginLink("microsoft")}
                onDisconnect={microsoft?.can_disconnect ? () => void disconnect("microsoft") : undefined}
              />
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            You cannot disconnect an identity method when doing so would leave the account without an allowed sign-in method.
          </p>
        </CardContent>
      </Card>

      {googlePasswordRequired && (
        <Card>
          <CardContent className="space-y-4 p-5">
            <div>
              <h2 className="font-semibold">Confirm your Ondar password</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Google authorization is complete. Ondar requires your password before attaching this identity to your account.
              </p>
            </div>
            <form className="space-y-3" onSubmit={completeGoogle}>
              <div>
                <Label htmlFor="google-link-password">Ondar password</Label>
                <Input
                  id="google-link-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  minLength={8}
                  maxLength={128}
                  required
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" loading={busy === "google-complete"} disabled={busy !== null || password.length < 8}>
                  Confirm and link Google
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => {
                    setGoogleState(null);
                    setGooglePasswordRequired(false);
                    setPassword("");
                    setNotice("Google linking was not completed.");
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function ProviderRow({
  name,
  description,
  connected,
  identifier,
  busy,
  onConnect,
  onDisconnect,
}: {
  name: string;
  description: string;
  connected: boolean;
  identifier?: string | null;
  busy: boolean;
  onConnect?: () => void;
  onDisconnect?: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="font-medium">{name}</span>
          <span className={connected ? "rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-800" : "rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-muted-foreground"}>
            {connected ? "Connected" : "Not connected"}
          </span>
        </div>
        <p className="mt-1 truncate text-sm text-muted-foreground">{identifier || description}</p>
      </div>
      <div className="flex shrink-0 gap-2">
        {connected && onDisconnect ? (
          <Button type="button" variant="outline" size="sm" onClick={onDisconnect} loading={busy}>
            Disconnect
          </Button>
        ) : !connected && onConnect ? (
          <Button type="button" variant="outline" size="sm" onClick={onConnect} loading={busy}>
            Connect
          </Button>
        ) : null}
      </div>
    </div>
  );
}
