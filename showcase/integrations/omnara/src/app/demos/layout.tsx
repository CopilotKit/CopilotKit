import { connection } from "next/server";
import type { ReactNode } from "react";
import { omnaraD6ProfileError } from "@/lib/d6-preflight";
import { FixturePreview } from "@/lib/fixture-preview";

export default async function DemoLayout({
  children,
}: {
  children: ReactNode;
}) {
  await connection();
  const isFixtureProfile =
    (await omnaraD6ProfileError(process.env)) === undefined;
  return isFixtureProfile ? (
    <FixturePreview>{children}</FixturePreview>
  ) : (
    children
  );
}
