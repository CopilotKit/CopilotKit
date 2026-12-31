import { describe, expect, it, vi } from "vitest";
import { MemoryStore, NotInstalledError } from "@copilotkit/channels-core";
import type { WebClient } from "@slack/web-api";
import {
  InstallationDirectory,
  Workspaces,
  describeSlackError,
} from "../workspaces.js";
import type { SlackInstallation } from "../workspaces.js";

const inst = (id: string): SlackInstallation => ({
  botToken: `xoxb-${id}`,
  botUserId: `U_${id}`,
});

describe("Workspaces", () => {
  it("identity is resolved once per team within the ttl", async () => {
    let now = 0;
    const authorize = vi.fn(async () => inst("A"));
    const ws = new Workspaces({ authorize, ttlMs: 1000, nowMs: () => now });
    expect(ws.multi).toBe(true);
    const [a, b] = await Promise.all([ws.identity("T1"), ws.identity("T1")]);
    expect(a.botUserId).toBe("U_A");
    expect(b).toBe(a);
    now = 999;
    await ws.identity("T1");
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledWith({
      teamId: "T1",
      enterpriseId: undefined,
      isEnterpriseInstall: false,
    });
    now = 1001;
    await ws.identity("T1");
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it("two teams get distinct identities", async () => {
    const authorize = vi.fn(async (s: { teamId?: string }) => inst(s.teamId!));
    const ws = new Workspaces({ authorize });
    const a = await ws.identity("T1");
    const b = await ws.identity("T2");
    expect(a.botUserId).toBe("U_T1");
    expect(b.botUserId).toBe("U_T2");
  });

  it("authorize returning null throws NotInstalledError", async () => {
    const authorize = vi.fn(async () => null);
    const ws = new Workspaces({ authorize });
    const err = await ws.identity("T1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotInstalledError);
    expect(String((err as Error).message)).not.toMatch(/xox/);
  });

  it("streaming health is per team in multi mode and shared in single mode", () => {
    const multi = new Workspaces({ authorize: async () => null });
    expect(multi.streaming("T1")).toBe(multi.streaming("T1"));
    expect(multi.streaming("T1")).not.toBe(multi.streaming("T2"));
    expect(multi.streaming("T1")).toEqual({
      nativeOk: true,
      taskChunksOk: true,
    });
    const single = new Workspaces({ single: () => inst("S") });
    expect(single.multi).toBe(false);
    expect(single.streaming("T1")).toBe(single.streaming("T2"));
    expect(single.streaming(undefined)).toBe(single.streaming("T1"));
  });
});

describe("Workspaces clientFor / run", () => {
  const fakeClient = (token: string) => ({ token }) as unknown as WebClient;

  it("a token_revoked response evicts the cache and the next call re-authorizes", async () => {
    const authorize = vi.fn(async () => inst("A"));
    const makeClient = vi.fn(fakeClient);
    const ws = new Workspaces({ authorize, makeClient });
    const revoked = Object.assign(new Error("An API error occurred"), {
      data: { error: "token_revoked" },
    });
    const err = await ws
      .run("T1", undefined, async () => {
        throw revoked;
      })
      .catch((e: unknown) => e);
    expect(err).toBe(revoked);
    await ws.run("T1", undefined, async (c) => c);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(makeClient).toHaveBeenCalledTimes(2);
  });

  it("creates one client per cached installation", async () => {
    const authorize = vi.fn(async () => inst("A"));
    const makeClient = vi.fn(fakeClient);
    const ws = new Workspaces({ authorize, makeClient });
    const [a, b] = await Promise.all([ws.clientFor("T1"), ws.clientFor("T1")]);
    expect(a).toBe(b);
    expect(makeClient).toHaveBeenCalledWith("xoxb-A", "T1");
    expect(makeClient).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("does not evict on unrelated errors", async () => {
    const authorize = vi.fn(async () => inst("A"));
    const ws = new Workspaces({ authorize, makeClient: fakeClient });
    await ws
      .run("T1", undefined, async () => {
        throw Object.assign(new Error("x"), { data: { error: "ratelimited" } });
      })
      .catch(() => undefined);
    await ws.clientFor("T1");
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("no token appears in a thrown error's message", async () => {
    const token = "xoxb-SECRET";
    const ws = new Workspaces({
      authorize: async () => ({ botToken: token, botUserId: "U" }),
      makeClient: fakeClient,
    });
    const revoked = Object.assign(new Error("token_revoked"), {
      data: { error: "token_revoked" },
    });
    const e1 = await ws
      .run("T1", undefined, async () => {
        throw revoked;
      })
      .catch((e: unknown) => e as Error);
    expect(e1.message).not.toContain(token);
    const none = new Workspaces({
      authorize: async () => null,
      makeClient: fakeClient,
    });
    const e2 = await none.clientFor("T1").catch((e: unknown) => e as Error);
    expect(e2).toBeInstanceOf(NotInstalledError);
    expect((e2 as Error).message).not.toContain(token);
  });

  it("authorize returning null throws NotInstalledError within one authorize call", async () => {
    const authorize = vi.fn(async () => null);
    const ws = new Workspaces({ authorize, makeClient: fakeClient });
    const err = await ws.clientFor("T1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotInstalledError);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("single mode returns the adapter's client", async () => {
    const current = fakeClient("single");
    const ws = new Workspaces({
      single: () => inst("S"),
      singleClient: () => current,
    });
    expect(await ws.clientFor(undefined)).toBe(current);
    expect(await ws.run("T9", undefined, async (c) => c)).toBe(current);
  });
});

describe("Workspaces org-wide installs", () => {
  it("passes the event's isEnterpriseInstall through, else derives it", async () => {
    const authorize = vi.fn(async () => inst("A"));
    const ws = new Workspaces({
      authorize,
      makeClient: (token) => ({ token }) as unknown as WebClient,
    });
    await ws.run("T1", "E1", async () => undefined, true);
    expect(authorize).toHaveBeenLastCalledWith({
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    await ws.identity("T2", "E1");
    expect(authorize).toHaveBeenLastCalledWith({
      teamId: "T2",
      enterpriseId: "E1",
      isEnterpriseInstall: false,
    });
    await ws.identity(undefined, "E2");
    expect(authorize).toHaveBeenLastCalledWith({
      teamId: undefined,
      enterpriseId: "E2",
      isEnterpriseInstall: true,
    });
  });
});

describe("describeSlackError", () => {
  it("keeps code, Slack error and message, never the request", () => {
    const err = Object.assign(new Error("A request error occurred: boom"), {
      code: "slack_webapi_request_error",
      original: { config: { headers: { Authorization: "Bearer xoxb-x" } } },
    });
    expect(describeSlackError(err)).toBe(
      "slack_webapi_request_error: A request error occurred: boom",
    );
    expect(
      describeSlackError({
        code: "slack_webapi_platform_error",
        data: { error: "channel_not_found" },
        message: "An API error occurred: channel_not_found",
      }),
    ).toBe(
      "slack_webapi_platform_error: channel_not_found: An API error occurred: channel_not_found",
    );
    expect(describeSlackError(null)).toBe("unknown error");
  });
});

describe("Workspaces evict", () => {
  function cached() {
    const authorize = vi.fn(async () => inst("x"));
    const ws = new Workspaces({ authorize });
    return { authorize, ws };
  }

  it("a team id evicts that team under any enterprise and nothing else", async () => {
    const { authorize, ws } = cached();
    await ws.identity("T1", "E1");
    await ws.identity("T1");
    await ws.identity("T2", "E1");
    authorize.mockClear();
    ws.evict("T1");
    await ws.identity("T1", "E1");
    await ws.identity("T1");
    await ws.identity("T2", "E1");
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(authorize.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      expect.objectContaining({ teamId: "T1", enterpriseId: "E1" }),
      expect.objectContaining({ teamId: "T1", enterpriseId: undefined }),
    ]);
  });

  it("an enterprise id evicts the org-wide install and every team under it", async () => {
    const { authorize, ws } = cached();
    await ws.identity(undefined, "E1", true);
    await ws.identity("T1", "E1");
    await ws.identity("T2", "E2");
    authorize.mockClear();
    ws.evict(undefined, "E1");
    await ws.identity(undefined, "E1", true);
    await ws.identity("T1", "E1");
    await ws.identity("T2", "E2");
    expect(authorize).toHaveBeenCalledTimes(2);
  });
});

describe("Workspaces run: token rotation expiry", () => {
  it.each(["token_expired", "not_authed"])(
    "a %s response evicts the cached installation so the next call re-authorizes",
    async (code) => {
      const authorize = vi.fn(async () => inst("A"));
      const makeClient = vi.fn(
        (token: string) => ({ token }) as unknown as WebClient,
      );
      const ws = new Workspaces({ authorize, makeClient });
      const expired = Object.assign(new Error("An API error occurred"), {
        data: { error: code },
      });
      const err = await ws
        .run("T1", undefined, async () => {
          throw expired;
        })
        .catch((e: unknown) => e);
      expect(err).toBe(expired);
      await ws.identity("T1");
      expect(authorize).toHaveBeenCalledTimes(2);
    },
  );
});

describe("Workspaces evict: the learned installation is forgotten too", () => {
  it("evict by team and by enterprise drops the directory entry and its stored key", async () => {
    const store = new MemoryStore();
    const directory = new InstallationDirectory();
    directory.attach(store);
    const ws = new Workspaces({
      authorize: async () => inst("A"),
      makeClient: (token) => ({ token }) as unknown as WebClient,
      directory,
    });
    await ws.identity("T5", "E1");
    await ws.identity("T6", "E1", true);
    await ws.identity("T7", "E7");
    await new Promise((r) => setTimeout(r, 0));
    for (const team of ["T5", "T6", "T7"]) {
      expect(await store.kv.get(`slack:installation:${team}`)).toBeDefined();
    }

    ws.evict("T5");
    expect(directory.lookup("T5")).toBeUndefined();
    ws.evict(undefined, "E1");
    expect(directory.lookup("T6")).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(await store.kv.get("slack:installation:T5")).toBeUndefined();
    expect(await store.kv.get("slack:installation:T6")).toBeUndefined();
    // Another team's installation stays learned.
    expect(directory.lookup("T7")).toEqual({
      teamId: "T7",
      enterpriseId: "E7",
    });
    expect(await store.kv.get("slack:installation:T7")).toEqual({
      enterpriseId: "E7",
    });
  });
});

describe("Workspaces: the org-wide flag is part of every installation lookup (R6-A1)", () => {
  /** Only the org-wide install of E1 exists; per-workspace E1-T5 does not. */
  function orgWideOnly(opts: { delay?: Promise<void> } = {}) {
    const calls: Array<Record<string, unknown>> = [];
    const authorize = vi.fn(
      async (s: {
        teamId?: string;
        enterpriseId?: string;
        isEnterpriseInstall: boolean;
      }) => {
        calls.push({ ...s });
        await opts.delay;
        return s.enterpriseId === "E1" && s.isEnterpriseInstall
          ? inst("E1")
          : null;
      },
    );
    return { authorize, calls };
  }

  it("a cached org-wide entry never answers a per-workspace lookup of the same team", async () => {
    const { authorize, calls } = orgWideOnly();
    const ws = new Workspaces({ authorize });
    await ws.identity("T5", "E1", true);
    await expect(ws.identity("T5", "E1", false)).rejects.toBeInstanceOf(
      NotInstalledError,
    );
    expect(calls).toEqual([
      { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: true },
      { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: false },
    ]);
  });

  it("concurrent lookups of one team with different flags share no promise", async () => {
    let release!: () => void;
    const delay = new Promise<void>((r) => (release = r));
    const { authorize, calls } = orgWideOnly({ delay });
    const ws = new Workspaces({ authorize });
    const wrong = ws.identity("T5", "E1", false).then(
      () => "accepted",
      (e: unknown) => e,
    );
    const right = ws.identity("T5", "E1", true).then(
      (id) => id,
      (e: unknown) => e,
    );
    release();
    expect(await wrong).toBeInstanceOf(NotInstalledError);
    expect(await right).toMatchObject({ installation: inst("E1") });
    expect(calls).toHaveLength(2);
  });

  it("a stale learned flag is probed per flag, and the accepted triple heals the entry", async () => {
    let now = 0;
    const { authorize, calls } = orgWideOnly();
    const store = new MemoryStore();
    await store.kv.set("slack:installation:T5", { enterpriseId: "E1" }, 1e9);
    const directory = new InstallationDirectory(() => now);
    directory.attach(store);
    const ws = new Workspaces({
      authorize,
      directory,
      ttlMs: 1000,
      nowMs: () => now,
    });
    const want = {
      teamId: "T5",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    };
    expect(await ws.addressed("T5")).toEqual(want);
    // Inside the cache window: the per-workspace probe must not be served
    // by the org-wide entry.
    expect(await ws.addressed("T5")).toEqual(want);
    expect(await store.kv.get("slack:installation:T5")).toEqual({
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    now = 5000;
    expect(await ws.addressed("T5")).toEqual(want);
    expect(calls.map((c) => c.isEnterpriseInstall)).toEqual([
      false,
      true,
      true,
    ]);
  });

  it("an unchanged learned entry is not rewritten by a proactive send", async () => {
    const authorize = vi.fn(async () => inst("E1T5"));
    const store = new MemoryStore();
    await store.kv.set("slack:installation:T5", { enterpriseId: "E1" }, 1e9);
    const set = vi.spyOn(store.kv, "set");
    const directory = new InstallationDirectory();
    directory.attach(store);
    const ws = new Workspaces({ authorize, directory });
    expect(await ws.addressed("T5")).toEqual({
      teamId: "T5",
      enterpriseId: "E1",
    });
    expect(set).not.toHaveBeenCalled();
  });

  it("the caller's flag is asked first, before the learned one", async () => {
    const { authorize, calls } = orgWideOnly();
    const store = new MemoryStore();
    await store.kv.set("slack:installation:T5", { enterpriseId: "E1" }, 1e9);
    const directory = new InstallationDirectory();
    directory.attach(store);
    const ws = new Workspaces({ authorize, directory });
    expect(await ws.addressed("T5", undefined, true)).toEqual({
      teamId: "T5",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    expect(calls).toEqual([
      { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: true },
    ]);
  });

  it("clients and revocation eviction are per flag too", async () => {
    const authorize = vi.fn(async (s: { isEnterpriseInstall: boolean }) =>
      inst(s.isEnterpriseInstall ? "org" : "team"),
    );
    const made: string[] = [];
    const ws = new Workspaces({
      authorize,
      makeClient: (token) => {
        made.push(token);
        return { token } as unknown as WebClient;
      },
    });
    const org = await ws.clientFor("T5", "E1", true);
    const team = await ws.clientFor("T5", "E1", false);
    expect(org).not.toBe(team);
    expect(made).toEqual(["xoxb-org", "xoxb-team"]);
    await expect(
      ws.run(
        "T5",
        "E1",
        async () => {
          throw Object.assign(new Error("revoked"), {
            data: { error: "token_revoked" },
          });
        },
        true,
      ),
    ).rejects.toThrow("revoked");
    // Only the org-wide entry was evicted.
    expect(await ws.clientFor("T5", "E1", false)).toBe(team);
    expect(await ws.clientFor("T5", "E1", true)).not.toBe(org);
    expect(authorize).toHaveBeenCalledTimes(3);
  });
});
