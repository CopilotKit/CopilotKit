import { connection } from "next/server";
import type { ReactNode } from "react";
import { FixturePreview } from "@/lib/fixture-preview";

export default async function DemoLayout({
  children,
}: {
  children: ReactNode;
}) {
  await connection();
  return process.env.OMNARA_PROFILE?.trim() ===
    "copilotkit-showcase-aimock-pni773" ? (
    <FixturePreview>{children}</FixturePreview>
  ) : (
    children
  );
}
