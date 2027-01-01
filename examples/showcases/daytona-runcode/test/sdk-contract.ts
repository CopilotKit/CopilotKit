// Type-only contract between the Daytona cookbook recipe and the pinned
// `@daytona/sdk`. This file is never executed: `npm test` type-checks it
// (with the whole app) against the installed SDK types, so an SDK pin that
// drops or changes an API the recipe or its "Going further" section uses
// fails the check.
import { Daytona } from "@daytona/sdk";
import type { ImageBuilder, Sandbox } from "@daytona/sdk/v2";

type RecipeLanguage = "python" | "typescript" | "javascript";
type DaytonaV2 = Daytona["v2"];
type CodeRunResult = Awaited<ReturnType<Sandbox["runCode"]>>;

// The recipe calls `new Daytona().v2` with no arguments (reads DAYTONA_API_KEY).
export const createClient: () => DaytonaV2 = () => new Daytona().v2;

export async function recipeContract(
  daytona: DaytonaV2,
  code: string,
  language: RecipeLanguage,
): Promise<{
  stdout: string;
  stderr: string;
  error: string | undefined;
  exitCode: number;
}> {
  const sandbox: Sandbox = await daytona.create({
    createTimeoutSeconds: 45,
    lifecyclePolicy: { timeoutSeconds: 300, onTimeout: "delete" },
  });
  try {
    const res: CodeRunResult = await sandbox.runCode(code, { language });
    // The recipe documents that an uncaught exception is on `error`, not in
    // `logs`, and that `exitCode` can be missing.
    return {
      stdout: res.logs.stdout,
      stderr: res.logs.stderr,
      error: res.error?.traceback.join("\n"),
      exitCode: res.process.exitCode ?? 1,
    };
  } finally {
    await sandbox.delete().catch(console.error);
  }
}

// APIs named in the recipe's "Going further" section.
export async function goingFurtherContract(
  daytona: DaytonaV2,
  toolchain: ImageBuilder,
): Promise<void> {
  const image = await daytona.images.build(toolchain);
  const sandbox = await daytona.create(image.id, {
    persistent: true,
    lifecyclePolicy: { timeoutSeconds: 3600, onTimeout: "stop" },
    networkPolicy: { blockAll: true, allowDomains: ["pypi.org"] },
  });
  await sandbox.stop();
  await sandbox.start({ queueTimeoutSeconds: 45 });
  await sandbox.ports.signedPreviewLink(3000);
  const res = await sandbox.exec("echo hi");
  void res.exitCode;
}
