import { connection } from "next/server";
import type { ReactNode } from "react";
import { createOmnaraFixturePreview } from "@/lib/d6-preflight";
import { FixturePreview } from "@/lib/fixture-preview";

const isFixturePreviewEnabled = createOmnaraFixturePreview(process.env);

export default async function DemoLayout({
  children,
}: {
  children: ReactNode;
}) {
  await connection();
  return (await isFixturePreviewEnabled()) ? (
    <FixturePreview>{children}</FixturePreview>
  ) : (
    children
  );
}
