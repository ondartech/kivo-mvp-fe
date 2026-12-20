import Link from "next/link";

import { Card, CardContent } from "@/components/ui/card";

/**
 * Retired browser-side OAuth callback. The registered provider callback must
 * target the server route /api/bff/oauth/{provider}/callback; this page deliberately
 * does not read authorization codes, PKCE verifiers or persist Core tokens.
 */
export default function OAuthCallbackPage() {
  return (
    <div className="min-h-screen grid place-items-center bg-background px-4">
      <Card className="w-full max-w-[420px]">
        <CardContent className="p-6 space-y-3 text-center">
          <p className="text-sm text-muted-foreground">
            This sign-in callback is no longer active. Start a new sign-in attempt.
          </p>
          <Link href="/login" className="text-sm underline">
            Back to sign in
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}
