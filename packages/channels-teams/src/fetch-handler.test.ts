import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, sign as rsaSign, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { CloudAdapter, MsalTokenProvider } from "@microsoft/agents-hosting";
import { resolveTeamsAuth } from "./auth-config.js";
import {
  createTeamsFetchHandler,
  MAX_TEAMS_BODY_BYTES,
} from "./fetch-handler.js";
import { teams } from "./adapter.js";

// The fetch handler must answer without express ever being loaded.
vi.mock("express", () => {
  throw new Error("express loaded");
});

/**
 * The fetch `Request` → `Response` ingress for Teams: the same inbound gate as
 * the express listener, then a tenant gate, then `CloudAdapter.process`.
 *
 * Local stand-ins (as in `ingress-auth.test.ts`), so nothing leaves the
 * machine: a local JWKS server reached through the SDK's `authorityEndpoint`
 * setting, tokens signed here with a local RSA key, and
 * `MsalTokenProvider.getAccessToken` returning a fixed fake app token.
 */

const SRC = dirname(fileURLToPath(import.meta.url));
const BOT_FRAMEWORK_KEYS = "https://login.botframework.com/v1/.well-known/keys";

/** The SDK's own `jwks-rsa` instance (resolved from the SDK, not from here). */
interface JwksClientLike {
  options: { jwksUri: string };
  getKeys(): Promise<unknown>;
}
const jwksRsa = createRequire(
  createRequire(import.meta.url).resolve("@microsoft/agents-hosting"),
)("jwks-rsa") as { JwksClient: { prototype: JwksClientLike } };

const APP_ID = "00000000-aaaa-bbbb-cccc-000000000123";
const TENANT = "tenant-1";
const FAKE_TOKEN = "FAKE-BOT-APP-TOKEN";
const KID = "local-test-key";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

/** An RS256 JWT for the bot, signed with the local key. */
function signToken(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }));
  const payload = b64url(
    JSON.stringify({
      aud: APP_ID,
      iss: `https://sts.windows.net/${TENANT}/`,
      iat: now,
      exp: now + 300,
      ...claims,
    }),
  );
  const signature = rsaSign(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    privateKey,
  );
  return `${header}.${payload}.${b64url(signature)}`;
}

interface Hit {
  url: string;
  authorization: string | undefined;
}

function recorder() {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits.push({
        url: req.url ?? "",
        authorization: req.headers.authorization,
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "activity-1" }));
    });
  });
  return { hits, server };
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function activity(serviceUrl: string, tenantId?: string) {
  return {
    type: "message",
    id: `m-${randomUUID()}`,
    text: "hi",
    channelId: "msteams",
    serviceUrl,
    conversation: { id: "conv-1", ...(tenantId ? { tenantId } : {}) },
    from: { id: "user-1", role: "user", name: "User" },
    recipient: { id: `28:${APP_ID}`, name: "bot" },
  };
}

function post(body: unknown, token?: string): Request {
  return new Request("http://bot.local/api/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("createTeamsFetchHandler", () => {
  const idp = http.createServer((_req, res) => {
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: KID,
      use: "sig",
      alg: "RS256",
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  const connector = recorder();
  let connectorUrl = "";
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "TEST_MODE",
    "authorityEndpoint",
    "clientId",
    "clientSecret",
    "tenantId",
  ];
  let getAccessToken: ReturnType<typeof vi.spyOn>;
  const origGetKeys = jwksRsa.JwksClient.prototype.getKeys;

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    const idpUrl = await listen(idp);
    connectorUrl = `${await listen(connector.server)}/`;
    // Make the SDK re-read env, and point its key lookup at the local JWKS.
    process.env.TEST_MODE = "true";
    process.env.authorityEndpoint = idpUrl;
    delete process.env.clientId;
    delete process.env.clientSecret;
    delete process.env.tenantId;
    getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue(FAKE_TOKEN);
    jwksRsa.JwksClient.prototype.getKeys = function (this: JwksClientLike) {
      if (this.options.jwksUri === BOT_FRAMEWORK_KEYS) {
        this.options.jwksUri = `${idpUrl}/botframework/keys`;
      }
      return origGetKeys.call(this);
    };
  });

  afterAll(async () => {
    getAccessToken.mockRestore();
    jwksRsa.JwksClient.prototype.getKeys = origGetKeys;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await Promise.all(
      [idp, connector.server].map((s) => new Promise((r) => s.close(r))),
    );
  });

  const credentials = {
    clientId: APP_ID,
    clientSecret: "local-secret",
    tenantId: TENANT,
  };

  function credentialedHandler(
    tenantAllowed?: (tenantId: string) => Promise<boolean>,
  ) {
    const onTurnContext = vi.fn().mockResolvedValue(undefined);
    const handler = createTeamsFetchHandler({
      adapter: new CloudAdapter(credentials),
      authConfig: resolveTeamsAuth(credentials),
      allowedServiceUrls: [connectorUrl],
      tenantAllowed,
      onTurnContext,
    });
    return { handler, onTurnContext };
  }

  it("bad JWT is 401 and nothing dispatches", async () => {
    const { handler, onTurnContext } = credentialedHandler(async () => true);
    const forged = signToken({ serviceurl: connectorUrl }).replace(
      /\.[^.]+$/,
      ".AAAA",
    );
    const res = await handler(post(activity(connectorUrl, TENANT), forged));
    expect(res.status).toBe(401);
    expect((await handler(post(activity(connectorUrl, TENANT)))).status).toBe(
      401,
    );
    expect(onTurnContext).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it("refused tenant is 200 and nothing dispatches", async () => {
    const tenantAllowed = vi.fn().mockResolvedValue(false);
    const { handler, onTurnContext } = credentialedHandler(tenantAllowed);
    const res = await handler(
      post(
        activity(connectorUrl, "other-tenant"),
        signToken({ serviceurl: connectorUrl }),
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(tenantAllowed).toHaveBeenCalledWith("other-tenant");
    expect(onTurnContext).not.toHaveBeenCalled();
  });

  it('activity without tenant id is refused when tenantAllowed is set (never admitted as "unknown")', async () => {
    const tenantAllowed = vi.fn().mockResolvedValue(true);
    const { handler, onTurnContext } = credentialedHandler(tenantAllowed);
    const res = await handler(
      post(activity(connectorUrl), signToken({ serviceurl: connectorUrl })),
    );
    expect(res.status).toBe(200);
    expect(tenantAllowed).not.toHaveBeenCalled();
    expect(onTurnContext).not.toHaveBeenCalled();
  });

  it("allowed tenant (from channelData) reaches onTurnContext", async () => {
    const tenantAllowed = vi.fn().mockResolvedValue(true);
    const { handler, onTurnContext } = credentialedHandler(tenantAllowed);
    const res = await handler(
      post(
        { ...activity(connectorUrl), channelData: { tenant: { id: TENANT } } },
        signToken({ serviceurl: connectorUrl }),
      ),
    );
    expect(res.status).toBe(200);
    expect(tenantAllowed).toHaveBeenCalledWith(TENANT);
    expect(onTurnContext).toHaveBeenCalledTimes(1);
  });

  it("tenantAllowed throwing is 500 and nothing dispatches", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { handler, onTurnContext } = credentialedHandler(async () => {
        throw new Error("store down");
      });
      const res = await handler(
        post(
          activity(connectorUrl, TENANT),
          signToken({ serviceurl: connectorUrl }),
        ),
      );
      expect(res.status).toBe(500);
      expect(onTurnContext).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("handler mode never loads express", async () => {
    const source = readFileSync(join(SRC, "fetch-handler.ts"), "utf8");
    expect(source).not.toMatch(/["']express["']/);

    // `express` is mocked to throw on load for this whole file; an anonymous
    // handler still answers.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const onTurnContext = vi.fn().mockResolvedValue(undefined);
      const handler = createTeamsFetchHandler({
        adapter: new CloudAdapter(),
        onTurnContext,
      });
      const res = await handler(post(activity(connectorUrl)));
      expect(res.status).toBe(200);
      expect(onTurnContext).toHaveBeenCalledTimes(1);
      expect(
        (await handler(new Request("http://bot.local/api/messages"))).status,
      ).toBe(405);
      const anonymousWarnings = warn.mock.calls.filter((args) =>
        String(args[0]).includes("unauthenticated requests"),
      );
      expect(anonymousWarnings).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  describe("body size cap (anonymous handler)", () => {
    function anonymousHandler() {
      const onTurnContext = vi.fn().mockResolvedValue(undefined);
      const handler = createTeamsFetchHandler({
        adapter: new CloudAdapter(),
        onTurnContext,
      });
      return { handler, onTurnContext };
    }

    let warn: ReturnType<typeof vi.spyOn>;
    beforeAll(() => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterAll(() => warn.mockRestore());

    it("a declared content-length over 100 kB is 413 before reading", async () => {
      const { handler, onTurnContext } = anonymousHandler();
      const { request, pulled } = streamedPost(new Uint8Array(1024), 4);
      request.headers.set("content-length", String(MAX_TEAMS_BODY_BYTES + 1));

      const res = await handler(request);

      expect(res.status).toBe(413);
      expect(pulled()).toBe(0);
      expect(onTurnContext).not.toHaveBeenCalled();
    });

    it("a streamed body past 100 kB is 413 and the rest is not read", async () => {
      const { handler, onTurnContext } = anonymousHandler();
      const chunk = new Uint8Array(16 * 1024);
      const { request, pulled } = streamedPost(chunk, 64);

      const res = await handler(request);

      expect(res.status).toBe(413);
      expect(pulled()).toBeLessThanOrEqual(
        MAX_TEAMS_BODY_BYTES / chunk.byteLength + 2,
      );
      expect(onTurnContext).not.toHaveBeenCalled();
    });

    it("an activity just under 100 kB still dispatches", async () => {
      const { handler, onTurnContext } = anonymousHandler();
      const base = activity(connectorUrl);
      const size = JSON.stringify(base).length;
      const padded = {
        ...base,
        channelData: { pad: "x".repeat(MAX_TEAMS_BODY_BYTES - size - 64) },
      };
      expect(JSON.stringify(padded).length).toBeLessThanOrEqual(
        MAX_TEAMS_BODY_BYTES,
      );

      const res = await handler(post(padded));

      expect(res.status).toBe(200);
      expect(onTurnContext).toHaveBeenCalledTimes(1);
    });
  });
});

describe("TeamsAdapter handler mode", () => {
  const idp = http.createServer((_req, res) => {
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: KID,
      use: "sig",
      alg: "RS256",
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  const connector = recorder();
  let connectorUrl = "";
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "TEST_MODE",
    "authorityEndpoint",
    "clientId",
    "clientSecret",
    "tenantId",
  ];
  let getAccessToken: ReturnType<typeof vi.spyOn>;
  const origGetKeys = jwksRsa.JwksClient.prototype.getKeys;

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    const idpUrl = await listen(idp);
    connectorUrl = `${await listen(connector.server)}/`;
    process.env.TEST_MODE = "true";
    process.env.authorityEndpoint = idpUrl;
    delete process.env.clientId;
    delete process.env.clientSecret;
    delete process.env.tenantId;
    getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue(FAKE_TOKEN);
    jwksRsa.JwksClient.prototype.getKeys = function (this: JwksClientLike) {
      if (this.options.jwksUri === BOT_FRAMEWORK_KEYS) {
        this.options.jwksUri = `${idpUrl}/botframework/keys`;
      }
      return origGetKeys.call(this);
    };
  });

  afterAll(async () => {
    getAccessToken.mockRestore();
    jwksRsa.JwksClient.prototype.getKeys = origGetKeys;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await Promise.all(
      [idp, connector.server].map((s) => new Promise((r) => s.close(r))),
    );
  });

  it("valid JWT and allowed tenant dispatches a message turn", async () => {
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: TENANT,
      allowedServiceUrls: [connectorUrl],
      tenantAllowed: async (t) => t === "tenant-1",
    });
    const onTurn = vi.fn().mockResolvedValue(undefined);
    await adapter.start({ onTurn } as never);
    try {
      const res = await adapter.handler!(
        new Request("http://bot.local/api/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${signToken({ serviceurl: connectorUrl })}`,
          },
          body: JSON.stringify(activity(connectorUrl, TENANT)),
        }),
      );
      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(onTurn).toHaveBeenCalledTimes(1));
      expect(onTurn.mock.calls[0]![0].userText).toBe("hi");
    } finally {
      await adapter.stop();
    }
  });

  describe("platform events through the handler", () => {
    function installationUpdate(tenantId: string) {
      return {
        type: "installationUpdate",
        id: `iu-${randomUUID()}`,
        action: "add",
        channelId: "msteams",
        serviceUrl: connectorUrl,
        conversation: { id: "conv-1", tenantId },
        from: { id: "user-1", role: "user", name: "User" },
        recipient: { id: `28:${APP_ID}`, name: "bot" },
      };
    }
    async function started(opts: { gateTenant?: boolean } = {}) {
      const adapter = teams({
        ingress: "handler",
        clientId: APP_ID,
        clientSecret: "local-secret",
        tenantId: TENANT,
        allowedServiceUrls: [connectorUrl],
        ...(opts.gateTenant === false
          ? {}
          : { tenantAllowed: async (t: string) => t === TENANT }),
      });
      const onTurn = vi.fn().mockResolvedValue(undefined);
      const onPlatformEvent = vi.fn().mockResolvedValue(undefined);
      await adapter.start({ onTurn, onPlatformEvent } as never);
      const send = (body: unknown, token?: string) =>
        adapter.handler!(
          new Request("http://bot.local/api/messages", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
          }),
        );
      return { adapter, onTurn, onPlatformEvent, send };
    }
    it("signed installationUpdate reaches onPlatformEvent and creates no turn", async () => {
      const { adapter, onTurn, onPlatformEvent, send } = await started();
      try {
        const body = installationUpdate(TENANT);
        const res = await send(body, signToken({ serviceurl: connectorUrl }));
        expect(res.status).toBe(200);
        await vi.waitFor(() =>
          expect(onPlatformEvent).toHaveBeenCalledTimes(1),
        );
        expect(onPlatformEvent.mock.calls[0]![0]).toMatchObject({
          platform: "teams",
          workspace: { id: TENANT },
          eventId: body.id,
          type: "installationUpdate",
          payload: { action: "add" },
        });
        expect(onTurn).not.toHaveBeenCalled();
      } finally {
        await adapter.stop();
      }
    });
    it("a platform-event handler that never resolves does not block the 200", async () => {
      const { adapter, onPlatformEvent, send } = await started();
      onPlatformEvent.mockReturnValue(new Promise<void>(() => {}));
      try {
        const res = await Promise.race([
          send(
            installationUpdate(TENANT),
            signToken({ serviceurl: connectorUrl }),
          ),
          new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 3000)),
        ]);
        expect(res).not.toBe("timeout");
        expect((res as Response).status).toBe(200);
        await vi.waitFor(() =>
          expect(onPlatformEvent).toHaveBeenCalledTimes(1),
        );
      } finally {
        await adapter.stop();
      }
    });
    it("unsigned installationUpdate is 401 and emits no platform event", async () => {
      const { adapter, onPlatformEvent, send } = await started();
      try {
        expect((await send(installationUpdate(TENANT))).status).toBe(401);
        expect(onPlatformEvent).not.toHaveBeenCalled();
      } finally {
        await adapter.stop();
      }
    });
    it("an activity without a tenant omits workspace.id", async () => {
      const { adapter, onPlatformEvent, send } = await started({
        gateTenant: false,
      });
      try {
        const body = installationUpdate(TENANT);
        delete (body.conversation as { tenantId?: string }).tenantId;
        const res = await send(body, signToken({ serviceurl: connectorUrl }));
        expect(res.status).toBe(200);
        await vi.waitFor(() =>
          expect(onPlatformEvent).toHaveBeenCalledTimes(1),
        );
        const evt = onPlatformEvent.mock.calls[0]![0];
        expect(evt.type).toBe("installationUpdate");
        expect("id" in evt.workspace).toBe(false);
      } finally {
        await adapter.stop();
      }
    });
    it("an empty channelData tenant id is omitted from workspace", async () => {
      const { adapter, onPlatformEvent, send } = await started({
        gateTenant: false,
      });
      try {
        const body = {
          ...installationUpdate(TENANT),
          conversation: { id: "conv-1" },
          channelData: { tenant: { id: "" } },
        };
        const res = await send(body, signToken({ serviceurl: connectorUrl }));
        expect(res.status).toBe(200);
        await vi.waitFor(() =>
          expect(onPlatformEvent).toHaveBeenCalledTimes(1),
        );
        expect("id" in onPlatformEvent.mock.calls[0]![0].workspace).toBe(false);
      } finally {
        await adapter.stop();
      }
    });
    it("a tenant only in channelData becomes workspace.id", async () => {
      const { adapter, onPlatformEvent, send } = await started();
      try {
        const body = {
          ...installationUpdate(TENANT),
          conversation: { id: "conv-1" },
          channelData: { tenant: { id: TENANT } },
        };
        const res = await send(body, signToken({ serviceurl: connectorUrl }));
        expect(res.status).toBe(200);
        await vi.waitFor(() =>
          expect(onPlatformEvent).toHaveBeenCalledTimes(1),
        );
        expect(onPlatformEvent.mock.calls[0]![0].workspace).toEqual({
          id: TENANT,
        });
      } finally {
        await adapter.stop();
      }
    });
    it("installationUpdate from a refused tenant emits no platform event", async () => {
      const { adapter, onPlatformEvent, send } = await started();
      try {
        const res = await send(
          installationUpdate("other-tenant"),
          signToken({ serviceurl: connectorUrl }),
        );
        expect(res.status).toBe(200);
        expect(onPlatformEvent).not.toHaveBeenCalled();
      } finally {
        await adapter.stop();
      }
    });
  });
});

describe("TeamsAdapter handler mode after stop", () => {
  const idp = http.createServer((_req, res) => {
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: KID,
      use: "sig",
      alg: "RS256",
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  let idpUrl = "";
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "TEST_MODE",
    "authorityEndpoint",
    "clientId",
    "clientSecret",
    "tenantId",
  ];
  let getAccessToken: ReturnType<typeof vi.spyOn>;
  const origGetKeys = jwksRsa.JwksClient.prototype.getKeys;
  const serviceUrl = "https://smba.trafficmanager.net/amer/";

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    idpUrl = await listen(idp);
    process.env.TEST_MODE = "true";
    process.env.authorityEndpoint = idpUrl;
    delete process.env.clientId;
    delete process.env.clientSecret;
    delete process.env.tenantId;
    getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue(FAKE_TOKEN);
    jwksRsa.JwksClient.prototype.getKeys = function (this: JwksClientLike) {
      if (this.options.jwksUri === BOT_FRAMEWORK_KEYS) {
        this.options.jwksUri = `${idpUrl}/botframework/keys`;
      }
      return origGetKeys.call(this);
    };
  });

  afterAll(async () => {
    getAccessToken.mockRestore();
    jwksRsa.JwksClient.prototype.getKeys = origGetKeys;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await new Promise((r) => idp.close(r));
  });

  it("answers 503 after stop and the sink receives nothing", async () => {
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: TENANT,
      tenantAllowed: async (t) => t === TENANT,
    });
    const onTurn = vi.fn().mockResolvedValue(undefined);
    await adapter.start({ onTurn } as never);
    await adapter.stop();

    const res = await adapter.handler!(
      new Request("http://bot.local/api/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${signToken({ serviceurl: serviceUrl })}`,
        },
        body: JSON.stringify(activity(serviceUrl, TENANT)),
      }),
    );
    expect(res.status).toBe(503);
    await new Promise((r) => setTimeout(r, 50));
    expect(onTurn).not.toHaveBeenCalled();
  });
});

/** A body streamed in chunks with no content-length, counting pulls. */
function streamedPost(chunk: Uint8Array, chunks: number) {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= chunks) {
          controller.close();
          return;
        }
        pulled++;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("http://bot.local/api/messages", {
    method: "POST",
    body,
    headers: { "content-type": "application/json" },
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => pulled };
}

function postWithToken(body: unknown, token: string): Request {
  return new Request("http://bot.local/api/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

describe("createTeamsFetchHandler security gates", () => {
  const idp = http.createServer((_req, res) => {
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: KID,
      use: "sig",
      alg: "RS256",
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "TEST_MODE",
    "authorityEndpoint",
    "clientId",
    "clientSecret",
    "tenantId",
  ];
  const ALLOWED = "https://smba.trafficmanager.net/amer/";
  let getAccessToken: ReturnType<typeof vi.spyOn>;
  const origGetKeys = jwksRsa.JwksClient.prototype.getKeys;
  const credentials = {
    clientId: APP_ID,
    clientSecret: "local-secret",
    tenantId: TENANT,
  };

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    const idpUrl = await listen(idp);
    process.env.TEST_MODE = "true";
    process.env.authorityEndpoint = idpUrl;
    delete process.env.clientId;
    delete process.env.clientSecret;
    delete process.env.tenantId;
    getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue(FAKE_TOKEN);
    jwksRsa.JwksClient.prototype.getKeys = function (this: JwksClientLike) {
      if (this.options.jwksUri === BOT_FRAMEWORK_KEYS) {
        this.options.jwksUri = `${idpUrl}/botframework/keys`;
      }
      return origGetKeys.call(this);
    };
  });

  afterAll(async () => {
    getAccessToken.mockRestore();
    jwksRsa.JwksClient.prototype.getKeys = origGetKeys;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await new Promise((r) => idp.close(r));
  });

  function handlerFor() {
    const onTurnContext = vi.fn().mockResolvedValue(undefined);
    const handler = createTeamsFetchHandler({
      adapter: new CloudAdapter(credentials),
      authConfig: resolveTeamsAuth(credentials),
      allowedServiceUrls: [],
      onTurnContext,
    });
    return { handler, onTurnContext };
  }

  it("a valid token with a serviceUrl that is not an allowed connector host is 403 before any dispatch or app token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { handler, onTurnContext } = handlerFor();
      const evil = "https://evil.example.com/";
      const res = await handler(
        postWithToken(activity(evil, TENANT), signToken({ serviceurl: evil })),
      );
      expect(res.status).toBe(403);
      expect(onTurnContext).not.toHaveBeenCalled();
      expect(getAccessToken).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("an allowed serviceUrl that differs from the token's serviceurl claim is 403 before any dispatch or app token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { handler, onTurnContext } = handlerFor();
      const res = await handler(
        postWithToken(
          activity(ALLOWED, TENANT),
          signToken({
            serviceurl: "https://smba.trafficmanager.net.evil.test/",
          }),
        ),
      );
      expect(res.status).toBe(403);
      expect(onTurnContext).not.toHaveBeenCalled();
      expect(getAccessToken).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("an adapter with an app id and no authConfig is refused at construction", () => {
    expect(() =>
      createTeamsFetchHandler({
        adapter: new CloudAdapter(credentials),
        onTurnContext: vi.fn(),
      }),
    ).toThrow(/no authConfig/);
  });
});

describe("TeamsAdapter edits a message after its turn has ended", () => {
  // The SDK hands every turn a `Proxy.revocable` TurnContext and revokes it
  // when the turn (here: the detached `continueConversation` run) ends. A ref
  // posted during the run and edited afterwards must re-enter the
  // conversation by reference instead of touching the revoked proxy.
  const idp = http.createServer((_req, res) => {
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: KID,
      use: "sig",
      alg: "RS256",
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [key] }));
  });
  const calls: { method: string; url: string; authorization?: string }[] = [];
  const connector = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "posted-1" }));
    });
  });
  let connectorUrl = "";
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "TEST_MODE",
    "authorityEndpoint",
    "clientId",
    "clientSecret",
    "tenantId",
  ];
  let getAccessToken: ReturnType<typeof vi.spyOn>;
  const origGetKeys = jwksRsa.JwksClient.prototype.getKeys;

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    const idpUrl = await listen(idp);
    connectorUrl = `${await listen(connector)}/`;
    process.env.TEST_MODE = "true";
    process.env.authorityEndpoint = idpUrl;
    delete process.env.clientId;
    delete process.env.clientSecret;
    delete process.env.tenantId;
    getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue(FAKE_TOKEN);
    jwksRsa.JwksClient.prototype.getKeys = function (this: JwksClientLike) {
      if (this.options.jwksUri === BOT_FRAMEWORK_KEYS) {
        this.options.jwksUri = `${idpUrl}/botframework/keys`;
      }
      return origGetKeys.call(this);
    };
  });

  afterAll(async () => {
    getAccessToken.mockRestore();
    jwksRsa.JwksClient.prototype.getKeys = origGetKeys;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await Promise.all(
      [idp, connector].map((s) => new Promise((r) => s.close(r))),
    );
  });

  it("update and delete reach the connector by reference once the turn context is revoked", async () => {
    const detached: Promise<unknown>[] = [];
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: TENANT,
      allowedServiceUrls: [connectorUrl],
      waitUntil: (p) => detached.push(p),
    });
    let ref: unknown;
    let target: unknown;
    let turnContext: { activity?: unknown } | undefined;
    const onTurn = vi.fn(async ({ replyTarget }) => {
      target = replyTarget;
      turnContext = replyTarget.context;
      ref = await adapter.post(replyTarget, [
        { type: "text", props: { value: "pick one" } },
      ] as never);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await adapter.start({ onTurn } as never);
    try {
      const res = await adapter.handler!(
        new Request("http://bot.local/api/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${signToken({ serviceurl: connectorUrl })}`,
          },
          body: JSON.stringify(activity(connectorUrl, TENANT)),
        }),
      );
      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(detached).toHaveLength(1));
      await Promise.all(detached);
      expect(onTurn).toHaveBeenCalledTimes(1);
      expect(ref).toMatchObject({ id: "posted-1" });
      // The SDK revoked the run's context when its turn ended.
      expect(() => turnContext!.activity).toThrow(TypeError);

      calls.length = 0;
      await adapter.update(
        ref as never,
        [{ type: "text", props: { value: "picked" } }] as never,
      );
      await adapter.delete(ref as never);
      // A target held past its turn posts by reference too.
      await adapter.post(
        target as never,
        [{ type: "text", props: { value: "later" } }] as never,
      );

      const activityUrl = "/v3/conversations/conv-1/activities/posted-1";
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ["PUT", activityUrl],
        ["DELETE", activityUrl],
        [
          "POST",
          expect.stringMatching(/^\/v3\/conversations\/conv-1\/activities/),
        ],
      ]);
      for (const c of calls) {
        expect(c.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
      }
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      await adapter.stop();
    }
  });
});
