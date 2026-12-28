import { redirect } from "next/navigation";

import { AppShell } from "@/components/kivo/app-shell";
import { getSession } from "@/lib/auth";

export default async function AuthedLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/login");

  const membership = session.memberships.find((item) => item.status === "ACTIVE");
  if (!membership) redirect("/onboarding");

  return <AppShell orgId={membership.organization_id}>{children}</AppShell>;
}
