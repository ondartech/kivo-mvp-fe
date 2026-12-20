"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { GoogleButton } from "@/components/auth/GoogleButton";
import { MicrosoftButton } from "@/components/auth/MicrosoftButton";
import {
  beginOAuth, startLoginChallenge, completeLoginChallenge, loginWithPassword,
  type LoginChallengeStart, type OAuthProvider,
} from "@/features/auth/api";
import { LoginChallenge } from "@/features/auth/login-challenge";
import { env } from "@/lib/env";
import { writeExperienceScope } from "@/lib/experience/ask-runtime";

function safeInternalNext(value: string): string | null {
  if (
    !value ||
    value.length > 2048 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    /%(?:2f|5c)/i.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) return null;
  try {
    const target = new URL(value, "https://ondar.invalid");
    if (
      target.origin !== "https://ondar.invalid" ||
      target.username ||
      target.password ||
      target.hash ||
      !target.pathname.startsWith("/") ||
      target.pathname.startsWith("//")
    ) return null;
    return target.pathname + target.search;
  } catch {
    return null;
  }
}

export default function LoginPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const next = safeInternalNext(searchParams.get("next") || "");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [oauthLoading, setOAuthLoading] = React.useState<OAuthProvider | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [challengeRequired, setChallengeRequired] = React.useState(false);
  const [challenge, setChallenge] = React.useState<LoginChallengeStart | null>(null);
  const [challengeProof, setChallengeProof] = React.useState<string | null>(null);
  const [challengeBusy, setChallengeBusy] = React.useState(false);
  // Each provider callback is asynchronous. Accept only one redemption per
  // challenge ticket; duplicate/late callbacks must not erase a valid proof.
  const redeemingAttempt = React.useRef<string | null>(null);
  const activeAttempt = React.useRef<string | null>(null);
  const challengeGeneration = React.useRef(0);

  const beginChallenge = async () => {
    const generation = ++challengeGeneration.current;
    setChallengeBusy(true);
    setError(null);
    setChallengeProof(null);
    activeAttempt.current = null;
    redeemingAttempt.current = null;
    try {
      const ticket = await startLoginChallenge(email);
      if (challengeGeneration.current !== generation) return;
      activeAttempt.current = ticket.attempt_id;
      setChallenge(ticket);
    } catch {
      if (challengeGeneration.current === generation) {
        setError("Verification cannot start right now. Please try again later.");
      }
    } finally {
      if (challengeGeneration.current === generation) setChallengeBusy(false);
    }
  };

  const acceptChallengeResponse = React.useCallback(async (token: string) => {
    if (!challenge || activeAttempt.current !== challenge.attempt_id) return;
    if (redeemingAttempt.current === challenge.attempt_id) return;
    redeemingAttempt.current = challenge.attempt_id;
    setChallengeBusy(true);
    try {
      const result = await completeLoginChallenge(email, challenge, token);
      if (activeAttempt.current !== challenge.attempt_id) return;
      activeAttempt.current = null;
      setChallengeProof(result.login_proof);
      setChallengeRequired(false);
      setChallenge(null);
      setError(null);
    } catch {
      if (activeAttempt.current !== challenge.attempt_id) return;
      activeAttempt.current = null;
      setChallenge(null);
      setChallengeRequired(true);
      setError("Verification was unsuccessful. Please start a new challenge.");
    } finally {
      if (activeAttempt.current === null) setChallengeBusy(false);
      if (redeemingAttempt.current === challenge.attempt_id) {
        redeemingAttempt.current = null;
      }
    }
  }, [email, challenge]);

  const failChallenge = React.useCallback((attemptId: string) => {
    // Stale provider callbacks cannot invalidate a newer attempt or its proof.
    if (
      activeAttempt.current !== attemptId ||
      redeemingAttempt.current !== null
    ) return;
    activeAttempt.current = null;
    setChallenge(null);
    setChallengeProof(null);
    setChallengeRequired(true);
    setError("Verification expired or could not load. Please try again.");
  }, []);

  const handleOAuth = async (provider: OAuthProvider) => {
    setError(null);
    setOAuthLoading(provider);
    try {
      const authorizationUrl = await beginOAuth(provider);
      // OAuth initiation is a same-origin POST so the server can enforce
      // Origin/Fetch Metadata before issuing the provider redirect.
      const form = document.createElement("form");
      form.method = "POST";
      form.action = authorizationUrl;
      form.hidden = true;
      document.body.appendChild(form);
      form.submit();
    } catch (e: any) {
      const providerName = provider === "google" ? "Google" : "Microsoft";
      setError(e?.message || `Failed to start ${providerName} sign-in`);
      setOAuthLoading(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const attemptedProof = challengeProof;
      if (attemptedProof) setChallengeProof(null);
      const body = await loginWithPassword({
        email,
        password,
        loginProof: attemptedProof,
      });
      // Proof is single-use; the server consumes it at Core on every attempt.
      if (attemptedProof) {
        setChallengeProof(null);
        setChallengeRequired(false);
      }
      const orgId = body?.memberships?.[0]?.organization_id;
      if (orgId) {
        writeExperienceScope({ organizationId: orgId, branchId: null });
        router.push("/app/dashboard");
      }
      else if (next) router.push(next);
      else router.push("/onboarding");
    } catch (e: any) {
      if (challengeProof) setChallengeRequired(true);
      if (e?.status === 429 && e?.code === "LOGIN_CHALLENGE_REQUIRED") {
        setChallengeRequired(true);
        setError("Sign-in is busy. Complete a verification challenge to continue.");
      } else if (e?.code === "LOGIN_CHALLENGE_REPLAYED" || e?.code === "LOGIN_CHALLENGE_INVALID") {
        setChallengeRequired(true);
        setError("Your verification expired. Please complete a new challenge.");
      } else if (e?.status === 429) {
        const seconds = Math.min(60, Math.max(1, Number.parseInt(e?.retryAfter || "1", 10) || 1));
        setError(`Sign-in traffic is unusually high. Try again in ${seconds} seconds.`);
      } else if (e?.status === 503) {
        setError("Sign-in is temporarily unavailable. Please try again shortly.");
      } else {
        setError(e?.message || "Sign in failed");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen grid place-items-center bg-background px-4">
      <Card className="w-full max-w-[420px]">
        <CardContent className="p-6 space-y-4">
          <div className="flex items-center gap-2">
            <div className="h-8 w-8 rounded-md bg-brand text-brand-foreground grid place-items-center font-semibold">K</div>
            <span className="font-semibold">Kivo</span>
          </div>
          <div>
            <h1 className="text-lg font-semibold">Welcome back</h1>
            <p className="text-sm text-muted-foreground">Sign in to track what you’re owed.</p>
          </div>

          <div className="space-y-2">
            <GoogleButton
              onClick={() => handleOAuth("google")}
              loading={oauthLoading === "google"}
              disabled={oauthLoading !== null}
            />
            {env.NEXT_PUBLIC_MICROSOFT_AUTH_ENABLED && (
              <MicrosoftButton
                onClick={() => handleOAuth("microsoft")}
                loading={oauthLoading === "microsoft"}
                disabled={oauthLoading !== null}
              />
            )}
          </div>

          <div className="relative flex items-center gap-3 py-1">
            <div className="h-px flex-1 bg-zinc-200" />
            <span className="text-xs text-muted-foreground">or</span>
            <div className="h-px flex-1 bg-zinc-200" />
          </div>

          <form onSubmit={handleSubmit} className="space-y-3">
            <div>
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                placeholder="sola@acme.ng"
                className="mt-1"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  ++challengeGeneration.current;
                  activeAttempt.current = null;
                  redeemingAttempt.current = null;
                  setChallenge(null);
                  setChallengeProof(null);
                  setChallengeRequired(false);
                }
                required
                autoComplete="email"
              />
            </div>
            <div>
              <div className="flex items-center justify-between">
                <Label htmlFor="password">Password</Label>
                <Link href="/forgot" className="text-xs text-muted-foreground underline">
                  Forgot password?
                </Link>
              </div>
              <Input
                id="password"
                type="password"
                className="mt-1"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
              />
            </div>
            {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
            {challengeRequired && !challenge && !challengeProof && (
              <Button
                type="button" variant="outline" className="w-full"
                disabled={challengeBusy} onClick={() => void beginChallenge()}
              >
                Verify to continue
              </Button>
            )}
            {challenge && (
              <LoginChallenge
                challenge={challenge}
                onResponse={acceptChallengeResponse}
                onError={() => failChallenge(challenge.attempt_id)}
              />
            )}
            {challengeProof && (
              <p className="text-sm" role="status">
                Verification complete. Select Sign in to continue.
              </p>
            )}
            <Button
              type="submit" className="w-full" loading={loading}
              disabled={challengeBusy || Boolean(challenge)}
            >
              Sign in
            </Button>
            <div className="text-center text-xs text-muted-foreground">
              Don&apos;t have an account?{" "}
              <Link href="/signup" className="underline">
                Create one
              </Link>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
