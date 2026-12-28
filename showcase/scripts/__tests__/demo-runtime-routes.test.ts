import fs from "node:fs";
import path from "node:path";
import { globSync } from "glob";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The demo apps are not installed here, so each route file is loaded with
// stubbed imports. The stubbed runtime records the handler options, and the
// tests call the hook that the route passes.

const SHOWCASE = path.resolve(__dirname, "../..");
const CREATES_HANDLER =
  /(?:createCopilot(?:RuntimeHandler|Endpoint|HonoHandler|ExpressHandler|NodeHandler)\w*|copilotRuntime\w*Endpoint)\(/;

const read = (file: string) =>
  fs.readFileSync(path.join(SHOWCASE, file), "utf-8");

const runtimeRoutes = globSync(
  ["integrations/*/src/**/*.{ts,tsx}", "shell/src/**/*.{ts,tsx}"],
  { cwd: SHOWCASE, ignore: ["**/node_modules/**", "**/*.test.*"] },
)
  .filter((file) => CREATES_HANDLER.test(read(file)))
  .sort();

/** Why a route can't reach the runtime's thread reads, or null if it can. */
function outOfReach(file: string): string | null {
  // Checks the visitor's session, and answers 404 for the thread endpoints.
  if (file.startsWith("integrations/omnara/")) return "own session check";

  const app = file.split("/src/")[0];
  const version: string = JSON.parse(read(`${app}/package.json`)).dependencies[
    "@copilotkit/runtime"
  ];
  const minor = Number(/1\.(\d+)/.exec(version)?.[1]);
  if (read(file).includes('mode: "single-route"')) {
    // `resource/request` carries thread calls over a single route. 1.68 does
    // not have it, and from 1.83 the runtime does not list threads by default.
    if (minor <= 68) return "no resource/request";
    if (minor >= 83) return "runtime default";
    return null;
  }
  const dir = path.dirname(file);
  const catchAll =
    dir.endsWith("[[...slug]]") ||
    fs.existsSync(path.join(SHOWCASE, dir, "[[...slug]]"));
  return catchAll ? null : "exact path only";
}

const gatedRoutes = runtimeRoutes.filter((file) => outOfReach(file) === null);

interface HandlerOptions {
  basePath: string;
  hooks?: {
    onBeforeHandler?: (ctx: {
      request: Request;
      route: { method: string };
    }) => unknown;
  };
}

/** A value that can be called, constructed and read to any depth. */
function anything(): unknown {
  const stub: unknown = new Proxy(function () {}, {
    apply: () => stub,
    construct: () => Object(stub),
    get: (_target, key) => {
      if (key === "then") return undefined; // never awaited as a promise
      return key === Symbol.toPrimitive ? () => "" : stub;
    },
  });
  return stub;
}

type Handler = (req: Request) => unknown;

async function handlerOptions(file: string): Promise<HandlerOptions> {
  const { outputText } = ts.transpileModule(read(file), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });

  const captured: HandlerOptions[] = [];
  const create = (options: HandlerOptions) => {
    captured.push(options);
    return async () => new Response();
  };
  const stubs: Record<string, unknown> = {
    "@copilotkit/runtime/v2": {
      BuiltInAgent: anything(),
      CopilotRuntime: anything(),
      InMemoryAgentRunner: anything(),
      createCopilotEndpoint: create,
      createCopilotRuntimeHandler: create,
    },
    "hono/vercel": { handle: () => async () => new Response() },
  };
  const wrappers: Record<string, unknown> = {
    withForwardedHeaders: (_req: Request, run: () => unknown) => run(),
    withCvdiagBackend: (handler: Handler) => handler,
  };
  const otherModule = new Proxy(
    {},
    { get: (_target, name) => wrappers[String(name)] ?? anything() },
  );
  const routeModule: { exports: { GET?: Handler; POST?: Handler } } = {
    exports: {},
  };
  new Function("require", "module", "exports", outputText)(
    (id: string) => stubs[id] ?? otherModule,
    routeModule,
    routeModule.exports,
  );
  // Most routes build their handler on a request.
  if (captured.length === 0) {
    await routeModule.exports.POST?.(
      new Request("http://localhost/", { method: "POST", body: "{}" }),
    );
  }

  expect(captured).toHaveLength(1);
  return captured[0];
}

async function statusFor(
  options: HandlerOptions,
  httpMethod: string,
  method: string,
): Promise<number | "handled"> {
  try {
    await options.hooks?.onBeforeHandler?.({
      request: new Request("http://localhost/", { method: httpMethod }),
      route: { method },
    });
    return "handled";
  } catch (error) {
    if (error instanceof Response) return error.status;
    throw error;
  }
}

describe("demo runtime routes", () => {
  it("finds the runtime routes", () => {
    const voice = gatedRoutes.filter((f) => f.includes("/copilotkit-voice/"));
    const auth = gatedRoutes.filter((f) => f.includes("/copilotkit-auth/"));
    expect(voice.length).toBeGreaterThanOrEqual(24);
    expect(auth.length).toBeGreaterThanOrEqual(24);
    expect(gatedRoutes).toContain(
      "shell/src/app/api/copilotkit/[[...slug]]/route.ts",
    );
  });

  it.each(gatedRoutes)("%s", async (file) => {
    const options = await handlerOptions(file);

    for (const method of [
      "threads/list",
      "threads/messages",
      "threads/events",
      "threads/state",
    ]) {
      expect(await statusFor(options, "GET", method), method).toBe(403);
    }
    for (const [httpMethod, method] of [
      ["GET", "info"],
      ["POST", "agent/run"],
      ["POST", "agent/connect"],
      ["POST", "agent/stop"],
      ["POST", "transcribe"],
      // The showcase probes free the in-memory store with this call.
      ["POST", "threads/clear"],
    ]) {
      expect(await statusFor(options, httpMethod, method), method).toBe(
        "handled",
      );
    }
  });
});
