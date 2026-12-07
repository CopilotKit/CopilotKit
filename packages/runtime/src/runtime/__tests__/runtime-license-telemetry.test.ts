import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  test,
  vi,
} from "vitest";

import {
  CopilotKitIntelligenceRuntime,
  CopilotKitRuntime,
  CopilotKitSseRuntime,
} from "../core/runtime";
import { lambdaClient, parseTelemetryIdFromLicense } from "@copilotkit/shared";
import { CopilotKitIntelligence } from "../intelligence-platform";
import { telemetry } from "../telemetry";
import type { RuntimeInstanceCreatedInfo } from "../telemetry/events";
import { handleRunAgent } from "../handlers/handle-run";

const inheritedTelemetrySampleRate = vi.hoisted(() => {
  const value = process.env.COPILOTKIT_TELEMETRY_SAMPLE_RATE;
  delete process.env.COPILOTKIT_TELEMETRY_SAMPLE_RATE;
  return value;
});

afterAll(() => {
  if (inheritedTelemetrySampleRate === undefined) {
    delete process.env.COPILOTKIT_TELEMETRY_SAMPLE_RATE;
  } else {
    process.env.COPILOTKIT_TELEMETRY_SAMPLE_RATE = inheritedTelemetrySampleRate;
  }
});

// A registered agent: `copilot_request_created` is captured only once the
// agent id has been validated, so the request path below must resolve to one.
const REQUEST_AGENT_ID = "test-agent";
const AGENTS = {
  [REQUEST_AGENT_ID]: { clone: () => ({}) },
} as unknown as Record<string, never>;
const IDENTIFY_USER = vi
  .fn()
  .mockResolvedValue({ id: "user-1", name: "User One" });

/** Create a real typed Intelligence client without opening a connection. */
function createIntelligenceClient(): CopilotKitIntelligence {
  return new CopilotKitIntelligence({
    apiUrl: "https://api.example.com",
    wsUrl: "wss://ws.example.com",
    apiKey: "cpk-project-key",
  });
}

/**
 * Every runtime construction path creates a telemetry scope. The scope keeps
 * its construction-time identity for all downstream events, including
 * instance_created, copilot_request_created, and agent_execution_*.
 *
 * Regression guard for the gap where only CopilotKitIntelligenceRuntime used the
 * license token, so self-hosted SSE users never got a telemetry_id.
 */
describe("runtime construction — telemetry license token", () => {
  // Real JWT shape with telemetry_id so the parser doesn't warn.
  const TOKEN = `header.${Buffer.from('{"telemetry_id":"abc-123"}').toString(
    "base64url",
  )}.sig`;

  let createScopeSpy: ReturnType<typeof vi.spyOn>;
  let setTelemetryIdentitySpy: ReturnType<typeof vi.spyOn>;
  let originalEnv: string | undefined;

  beforeEach(() => {
    // Assert constructors create a scope without using the legacy setter.
    createScopeSpy = vi.spyOn(telemetry, "createScope");
    setTelemetryIdentitySpy = vi.spyOn(telemetry, "setTelemetryIdentity");
    originalEnv = process.env.COPILOTKIT_LICENSE_TOKEN;
    delete process.env.COPILOTKIT_LICENSE_TOKEN;
  });

  afterEach(() => {
    setTelemetryIdentitySpy.mockRestore();
    createScopeSpy.mockRestore();
    if (originalEnv === undefined) {
      delete process.env.COPILOTKIT_LICENSE_TOKEN;
    } else {
      process.env.COPILOTKIT_LICENSE_TOKEN = originalEnv;
    }
  });

  describe("CopilotKitSseRuntime (self-hosted, direct)", () => {
    it("forwards an explicit licenseToken option to telemetry", () => {
      const runtime = new CopilotKitSseRuntime({
        agents: AGENTS,
        licenseToken: TOKEN,
      });

      expect(runtime.mode).toBe("sse");
      expect(createScopeSpy).toHaveBeenCalledTimes(1);
      expect(createScopeSpy).toHaveBeenCalledWith({
        licenseToken: TOKEN,
      });
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });

    it("falls back to COPILOTKIT_LICENSE_TOKEN when no option is given", () => {
      process.env.COPILOTKIT_LICENSE_TOKEN = TOKEN;

      const runtime = new CopilotKitSseRuntime({ agents: AGENTS });

      expect(runtime.mode).toBe("sse");
      expect(createScopeSpy).toHaveBeenCalledTimes(1);
      expect(createScopeSpy).toHaveBeenCalledWith({
        licenseToken: TOKEN,
      });
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });

    it("does not set a token when none is provided", () => {
      const runtime = new CopilotKitSseRuntime({ agents: AGENTS });

      expect(runtime.mode).toBe("sse");
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });
  });

  describe("CopilotKitRuntime shim — SSE delegate (self-hosted, default entrypoint)", () => {
    it("forwards an explicit licenseToken option to telemetry", () => {
      const runtime = new CopilotKitRuntime({
        agents: AGENTS,
        licenseToken: TOKEN,
      });

      expect(runtime.mode).toBe("sse");
      expect(createScopeSpy).toHaveBeenCalledTimes(1);
      expect(createScopeSpy).toHaveBeenCalledWith({
        licenseToken: TOKEN,
      });
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });

    it("falls back to COPILOTKIT_LICENSE_TOKEN when no option is given", () => {
      process.env.COPILOTKIT_LICENSE_TOKEN = TOKEN;

      const runtime = new CopilotKitRuntime({ agents: AGENTS });

      expect(runtime.mode).toBe("sse");
      expect(createScopeSpy).toHaveBeenCalledTimes(1);
      expect(createScopeSpy).toHaveBeenCalledWith({
        licenseToken: TOKEN,
      });
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });
  });

  describe("CopilotKitIntelligenceRuntime (direct)", () => {
    it("forwards the licenseToken exactly once (no double-set after hoist)", () => {
      const runtime = new CopilotKitIntelligenceRuntime({
        agents: AGENTS,
        intelligence: createIntelligenceClient(),
        identifyUser: IDENTIFY_USER,
        licenseToken: TOKEN,
      });

      expect(runtime.mode).toBe("intelligence");
      expect(createScopeSpy).toHaveBeenCalledTimes(1);
      expect(createScopeSpy).toHaveBeenCalledWith({
        licenseToken: TOKEN,
      });
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });

    it("falls back to COPILOTKIT_LICENSE_TOKEN when no option is given", () => {
      process.env.COPILOTKIT_LICENSE_TOKEN = TOKEN;

      const runtime = new CopilotKitIntelligenceRuntime({
        agents: AGENTS,
        intelligence: createIntelligenceClient(),
        identifyUser: IDENTIFY_USER,
      });

      expect(runtime.mode).toBe("intelligence");
      expect(createScopeSpy).toHaveBeenCalledTimes(1);
      expect(createScopeSpy).toHaveBeenCalledWith({
        licenseToken: TOKEN,
      });
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });

    it("treats blank option and environment license tokens as unconfigured", async () => {
      process.env.COPILOTKIT_LICENSE_TOKEN = " \t ";

      const runtime = new CopilotKitIntelligenceRuntime({
        agents: AGENTS,
        intelligence: createIntelligenceClient(),
        identifyUser: IDENTIFY_USER,
        licenseToken: "",
      });

      expect((await runtime.getLicenseChecker()).getStatus()).toMatchObject({
        error: null,
        license: null,
        valid: false,
      });
      expect(createScopeSpy).toHaveBeenCalledWith({});
    });
  });

  describe("CopilotKitRuntime shim — Intelligence delegate", () => {
    it("forwards the licenseToken exactly once", () => {
      const runtime = new CopilotKitRuntime({
        agents: AGENTS,
        intelligence: createIntelligenceClient(),
        identifyUser: IDENTIFY_USER,
        licenseToken: TOKEN,
      });

      expect(runtime.mode).toBe("intelligence");
      expect(createScopeSpy).toHaveBeenCalledTimes(1);
      expect(createScopeSpy).toHaveBeenCalledWith({
        licenseToken: TOKEN,
      });
      expect(setTelemetryIdentitySpy).not.toHaveBeenCalled();
    });
  });
});

interface RuntimeTelemetryIdentityCase {
  label: string;
  telemetryId?: string;
  environmentTelemetryId?: string;
  licenseToken?: string;
  environmentLicenseToken?: string;
  expectedIdentity: {
    telemetryId?: string;
    licenseToken?: string;
  };
}

interface RuntimeConstructorCase {
  label: string;
  expectedMode: "sse" | "intelligence";
  construct(options: {
    telemetryId?: string;
    licenseToken?: string;
  }): CopilotKitRuntime | CopilotKitSseRuntime | CopilotKitIntelligenceRuntime;
}

/** Installs scope, legacy-setter, sampling, and sink spies. */
function installRuntimeTelemetryIdentitySpies() {
  const createScope = vi.spyOn(telemetry, "createScope");
  const setTelemetryIdentity = vi.spyOn(telemetry, "setTelemetryIdentity");
  const send = vi.spyOn(lambdaClient, "send");
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  const fetchMock = vi.fn(
    (_input: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(new Response(null, { status: 200 })),
  );
  vi.stubGlobal("fetch", fetchMock);

  return {
    fetchMock,
    random,
    send,
    setTelemetryIdentity,
    createScope,
    restore: () => {
      random.mockRestore();
      send.mockRestore();
      setTelemetryIdentity.mockRestore();
      createScope.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    },
  };
}

const LEGACY_IDENTITY_TOKEN = `header.${Buffer.from(
  '{"telemetry_id":"legacy-license-id"}',
).toString("base64url")}.sig`;

const runtimeTelemetryIdentityCases: readonly RuntimeTelemetryIdentityCase[] = [
  {
    label: "explicit telemetryId over environment and legacy license",
    telemetryId: "explicit-telemetry-id",
    environmentTelemetryId: "environment-telemetry-id",
    licenseToken: LEGACY_IDENTITY_TOKEN,
    expectedIdentity: { telemetryId: "explicit-telemetry-id" },
  },
  {
    label: "CPK_TELEMETRY_ID over legacy license",
    environmentTelemetryId: "environment-telemetry-id",
    licenseToken: LEGACY_IDENTITY_TOKEN,
    expectedIdentity: { telemetryId: "environment-telemetry-id" },
  },
  {
    label: "CPK_TELEMETRY_ID when the explicit telemetryId is empty",
    telemetryId: "",
    environmentTelemetryId: "environment-telemetry-id",
    licenseToken: LEGACY_IDENTITY_TOKEN,
    expectedIdentity: { telemetryId: "environment-telemetry-id" },
  },
  {
    label: "legacy license when standalone option and environment are blank",
    telemetryId: " \t ",
    environmentTelemetryId: "",
    licenseToken: LEGACY_IDENTITY_TOKEN,
    expectedIdentity: { licenseToken: LEGACY_IDENTITY_TOKEN },
  },
  {
    label:
      "anonymous identity when standalone option and environment are blank",
    telemetryId: "",
    environmentTelemetryId: " \t ",
    expectedIdentity: {},
  },
  {
    label: "explicit telemetryId normalized for HTTP transport",
    telemetryId: "\t explicit-telemetry-id \t",
    environmentTelemetryId: "environment-telemetry-id",
    licenseToken: LEGACY_IDENTITY_TOKEN,
    expectedIdentity: { telemetryId: "explicit-telemetry-id" },
  },
  {
    label: "legacy license when no standalone identity exists",
    licenseToken: LEGACY_IDENTITY_TOKEN,
    expectedIdentity: { licenseToken: LEGACY_IDENTITY_TOKEN },
  },
  {
    label: "environment license when the explicit license is blank",
    licenseToken: " \t ",
    environmentLicenseToken: LEGACY_IDENTITY_TOKEN,
    expectedIdentity: { licenseToken: LEGACY_IDENTITY_TOKEN },
  },
  {
    label: "anonymous identity when every license source is blank",
    licenseToken: "",
    environmentLicenseToken: " \t ",
    expectedIdentity: {},
  },
  {
    label: "anonymous identity when no identity source exists",
    expectedIdentity: {},
  },
  {
    label: "newline-containing standalone identity sends anonymously",
    telemetryId: "bad\nid",
    expectedIdentity: {},
  },
  {
    label: "NUL-containing standalone identity sends anonymously",
    telemetryId: "bad\u0000id",
    expectedIdentity: {},
  },
  {
    label: "non-ByteString standalone identity sends anonymously",
    telemetryId: "tenant-🚀",
    expectedIdentity: {},
  },
];

const runtimeConstructorCases = [
  {
    label: "CopilotKitRuntime SSE shim",
    expectedMode: "sse",
    construct: ({ telemetryId, licenseToken }) =>
      new CopilotKitRuntime({
        agents: AGENTS,
        telemetryId,
        licenseToken,
      }),
  },
  {
    label: "direct CopilotKitSseRuntime",
    expectedMode: "sse",
    construct: ({ telemetryId, licenseToken }) =>
      new CopilotKitSseRuntime({
        agents: AGENTS,
        telemetryId,
        licenseToken,
      }),
  },
  {
    label: "direct CopilotKitIntelligenceRuntime",
    expectedMode: "intelligence",
    construct: ({ telemetryId, licenseToken }) =>
      new CopilotKitIntelligenceRuntime({
        agents: AGENTS,
        intelligence: createIntelligenceClient(),
        identifyUser: IDENTIFY_USER,
        telemetryId,
        licenseToken,
      }),
  },
] satisfies readonly RuntimeConstructorCase[];

const runtimeConstructorIdentityCases = runtimeConstructorCases.flatMap(
  (constructorCase) =>
    runtimeTelemetryIdentityCases.map((identityCase) => ({
      constructorCase,
      identityCase,
    })),
);

const INSTANCE_CREATED_PROPERTIES = {
  actionsAmount: 0,
  endpointTypes: [],
  endpointsAmount: 0,
  "cloud.api_key_provided": false,
} satisfies RuntimeInstanceCreatedInfo;

test.each(runtimeConstructorIdentityCases)(
  "$constructorCase.label resolves $identityCase.label through one atomic telemetry configuration",
  async ({ constructorCase, identityCase }) => {
    const {
      fetchMock,
      random,
      send,
      setTelemetryIdentity,
      createScope,
      restore,
    } = installRuntimeTelemetryIdentitySpies();
    vi.stubEnv("CPK_TELEMETRY_ID", identityCase.environmentTelemetryId);
    vi.stubEnv("COPILOTKIT_TELEMETRY_ID", "unsupported-alias");
    vi.stubEnv(
      "COPILOTKIT_LICENSE_TOKEN",
      identityCase.environmentLicenseToken,
    );

    try {
      const runtime = constructorCase.construct({
        telemetryId: identityCase.telemetryId,
        licenseToken: identityCase.licenseToken,
      });

      expect(runtime.mode).toBe(constructorCase.expectedMode);
      expect(createScope).toHaveBeenCalledTimes(1);
      expect(createScope).toHaveBeenCalledWith(identityCase.expectedIdentity);
      expect(setTelemetryIdentity).not.toHaveBeenCalled();

      await runtime.telemetry.capture(
        "oss.runtime.instance_created",
        INSTANCE_CREATED_PROPERTIES,
      );

      expect(send).toHaveBeenCalledTimes(1);
      const hasLicenseIdentity =
        parseTelemetryIdFromLicense(
          identityCase.expectedIdentity.licenseToken,
        ) !== null;
      // This client does not sample, so it never draws a random number —
      // identity decides what the event says about itself, not whether it
      // is sent at all.
      expect(random).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          licenseToken: identityCase.expectedIdentity.licenseToken,
          telemetryId: identityCase.expectedIdentity.telemetryId,
        }),
      );
      expect(send.mock.calls[0]?.[0].globalProperties).toEqual({
        sampleRate: 1,
        sampleRateAdjustmentFactor: 0,
        sampleWeight: 1,
        telemetry_emitter: "v2-runtime",
        telemetry_surface: "v2",
        telemetry_identified: hasLicenseIdentity,
        telemetry_transport: "lambda",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
      const expectedTelemetryId =
        identityCase.expectedIdentity.telemetryId ??
        parseTelemetryIdFromLicense(identityCase.expectedIdentity.licenseToken);
      expect(headers.get("X-CopilotKit-Telemetry-Id")).toBe(
        expectedTelemetryId ?? null,
      );
    } finally {
      restore();
    }
  },
);

test.each(runtimeConstructorCases)(
  "$label creates an anonymous scope without rewriting an identified runtime",
  async (constructorCase) => {
    const {
      fetchMock,
      random,
      send,
      setTelemetryIdentity,
      createScope,
      restore,
    } = installRuntimeTelemetryIdentitySpies();
    vi.stubEnv("CPK_TELEMETRY_ID", undefined);
    vi.stubEnv("COPILOTKIT_LICENSE_TOKEN", undefined);

    try {
      const identifiedRuntime = constructorCase.construct({
        licenseToken: LEGACY_IDENTITY_TOKEN,
      });
      createScope.mockClear();
      setTelemetryIdentity.mockClear();
      send.mockClear();
      fetchMock.mockClear();

      const anonymousRuntime = constructorCase.construct({});

      expect([identifiedRuntime.mode, anonymousRuntime.mode]).toEqual([
        constructorCase.expectedMode,
        constructorCase.expectedMode,
      ]);
      expect(createScope).toHaveBeenCalledTimes(1);
      expect(createScope).toHaveBeenCalledWith({});
      expect(setTelemetryIdentity).not.toHaveBeenCalled();

      await anonymousRuntime.telemetry.capture(
        "oss.runtime.instance_created",
        INSTANCE_CREATED_PROPERTIES,
      );

      expect(random).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        licenseToken: undefined,
        telemetryId: undefined,
      });
      expect(send.mock.calls[0]?.[0].globalProperties).toEqual({
        sampleRate: 1,
        sampleRateAdjustmentFactor: 0,
        sampleWeight: 1,
        telemetry_emitter: "v2-runtime",
        telemetry_surface: "v2",
        telemetry_identified: false,
        telemetry_transport: "lambda",
      });
      const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
      expect(headers.get("X-CopilotKit-Telemetry-Id")).toBeNull();
    } finally {
      restore();
    }
  },
);

/** Emits the request-created event through the runtime-bound V2 request path. */
async function emitRuntimeRequest(
  runtime:
    | CopilotKitRuntime
    | CopilotKitSseRuntime
    | CopilotKitIntelligenceRuntime,
): Promise<Response> {
  return handleRunAgent({
    runtime,
    request: new Request(`https://example.com/agent/${REQUEST_AGENT_ID}/run`, {
      method: "POST",
    }),
    agentId: REQUEST_AGENT_ID,
  });
}

test("a licensed runtime keeps its identity after an anonymous runtime is constructed", async () => {
  // Constructing a second, anonymous runtime must not rewrite the first
  // runtime's scope. Both events are sent — nothing is sampled — so what
  // separates them is the identity each one carries.
  const { fetchMock, random, send, restore } =
    installRuntimeTelemetryIdentitySpies();
  vi.stubEnv("CPK_TELEMETRY_ID", undefined);
  vi.stubEnv("COPILOTKIT_LICENSE_TOKEN", undefined);

  try {
    const licensedRuntime = new CopilotKitSseRuntime({
      agents: AGENTS,
      licenseToken: LEGACY_IDENTITY_TOKEN,
    });
    const anonymousRuntime = new CopilotKitSseRuntime({ agents: AGENTS });

    await emitRuntimeRequest(licensedRuntime);
    await emitRuntimeRequest(anonymousRuntime);

    expect(random).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([options]) => options.licenseToken)).toEqual([
      LEGACY_IDENTITY_TOKEN,
      undefined,
    ]);
    expect(send.mock.calls[0]?.[0].globalProperties).toMatchObject({
      telemetry_identified: true,
    });
    expect(send.mock.calls[1]?.[0].globalProperties).toMatchObject({
      telemetry_identified: false,
    });
    expect(
      fetchMock.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("X-CopilotKit-Telemetry-Id"),
      ),
    ).toEqual(["legacy-license-id", null]);
  } finally {
    restore();
  }
});

test("two standalone-identified runtimes keep their own request identity", async () => {
  const { fetchMock, random, send, restore } =
    installRuntimeTelemetryIdentitySpies();
  vi.stubEnv("CPK_TELEMETRY_ID", undefined);
  vi.stubEnv("COPILOTKIT_LICENSE_TOKEN", undefined);

  try {
    const runtimeA = new CopilotKitSseRuntime({
      agents: AGENTS,
      telemetryId: "runtime-a",
    });
    const runtimeB = new CopilotKitSseRuntime({
      agents: AGENTS,
      telemetryId: "runtime-b",
    });

    await emitRuntimeRequest(runtimeA);
    await emitRuntimeRequest(runtimeB);

    expect(random).not.toHaveBeenCalled();
    expect(send.mock.calls).toEqual([
      [
        expect.objectContaining({
          event: "oss.runtime.copilot_request_created",
          licenseToken: undefined,
          telemetryId: "runtime-a",
        }),
      ],
      [
        expect.objectContaining({
          event: "oss.runtime.copilot_request_created",
          licenseToken: undefined,
          telemetryId: "runtime-b",
        }),
      ],
    ]);
    expect(
      fetchMock.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("X-CopilotKit-Telemetry-Id"),
      ),
    ).toEqual(["runtime-a", "runtime-b"]);
  } finally {
    restore();
  }
});
