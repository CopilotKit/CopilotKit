import { describe, expect, it } from "vitest";
import {
  checkSupersededPublishedPins,
  crossScopeEdges,
  findExactCrossScopePins,
  findSupersededPublishedPins,
  registryDependents,
} from "./cross-scope-pins.js";
import type { PublishedManifest, ScopedManifest } from "./cross-scope-pins.js";
import type { ReleaseConfig } from "./config.js";

/**
 * `@copilotkit/angular` is released on its own version line and pinned
 * `@copilotkit/core` at an exact version, so the four days between
 * `angular@0.4.0` and `angular@0.5.0` resolved two copies of core in every
 * Angular journey obeying the dependency floor (OSS-1107). These cover the two
 * halves that stop it: no exact pin may cross a scope boundary, and no scope
 * may publish a version the other scopes' published ranges have stopped
 * admitting.
 */

const CONFIG: ReleaseConfig = {
  prereleaseTag: "canary",
  scopes: {
    angular: {
      packages: ["@copilotkit/angular"],
      sharedVersion: false,
      versionSource: "@copilotkit/angular",
    },
    channels: {
      packages: ["@copilotkit/channels-core", "@copilotkit/channels"],
      sharedVersion: true,
      versionSource: "@copilotkit/channels",
    },
    monorepo: {
      packages: ["@copilotkit/core", "@copilotkit/runtime"],
      sharedVersion: true,
      versionSource: "@copilotkit/core",
    },
  },
};

/** A workspace manifest reduced to what the check reads. */
function manifest(
  name: string,
  dependencies: Record<string, string> = {},
  extra: Partial<ScopedManifest> = {},
): ScopedManifest {
  return { dependencies, name, version: "1.0.0", ...extra };
}

/** What one package declares on the registry, keyed by dependency field. */
function published(
  fields: Partial<Record<string, Record<string, string>>>,
): PublishedManifest {
  return fields as PublishedManifest;
}

describe("crossScopeEdges", () => {
  it("reports a runtime dependency that crosses a scope boundary", () => {
    const edges = crossScopeEdges(
      [
        manifest("@copilotkit/angular", { "@copilotkit/core": "workspace:^" }),
        manifest("@copilotkit/core"),
      ],
      CONFIG,
    );

    expect(edges).toEqual([
      {
        dependency: "@copilotkit/core",
        dependencyScope: "monorepo",
        field: "dependencies",
        package: "@copilotkit/angular",
        packageScope: "angular",
        range: "workspace:^",
      },
    ]);
  });

  it("ignores a dependency inside the same scope", () => {
    // Same-scope packages share a version and publish together, so an exact pin
    // between them can never point at a version that is not being released.
    expect(
      crossScopeEdges(
        [
          manifest("@copilotkit/runtime", {
            "@copilotkit/core": "workspace:*",
          }),
          manifest("@copilotkit/core"),
        ],
        CONFIG,
      ),
    ).toEqual([]);
  });

  it("ignores devDependencies, which are never published", () => {
    expect(
      crossScopeEdges(
        [
          manifest(
            "@copilotkit/runtime",
            {},
            { devDependencies: { "@copilotkit/channels": "workspace:*" } },
          ),
        ],
        CONFIG,
      ),
    ).toEqual([]);
  });

  it("reads peerDependencies, which a consumer does have to satisfy", () => {
    expect(
      crossScopeEdges(
        [
          manifest(
            "@copilotkit/angular",
            {},
            { peerDependencies: { "@copilotkit/core": "workspace:^" } },
          ),
        ],
        CONFIG,
      ).map((edge) => edge.field),
    ).toEqual(["peerDependencies"]);
  });

  it("ignores a package that no release scope publishes", () => {
    expect(
      crossScopeEdges(
        [manifest("@copilotkit/demo", { "@copilotkit/core": "workspace:*" })],
        CONFIG,
      ),
    ).toEqual([]);
  });
});

describe("findExactCrossScopePins", () => {
  it("names an exact cross-scope pin, which is what OSS-1107 shipped", () => {
    const problems = findExactCrossScopePins(
      [
        manifest("@copilotkit/angular", { "@copilotkit/core": "workspace:*" }),
        manifest("@copilotkit/core"),
      ],
      CONFIG,
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@copilotkit/angular");
    expect(problems[0]).toContain("@copilotkit/core");
    expect(problems[0]).toContain("workspace:^");
  });

  it("accepts a range that a later release of the other scope satisfies", () => {
    expect(
      findExactCrossScopePins(
        [
          manifest("@copilotkit/angular", {
            "@copilotkit/core": "workspace:^",
          }),
          manifest("@copilotkit/core"),
        ],
        CONFIG,
      ),
    ).toEqual([]);
  });

  it("rejects a hand-written exact version as well as workspace:*", () => {
    // `pnpm pack` rewrites `workspace:*` into an exact version, so the two are
    // the same defect written differently.
    expect(
      findExactCrossScopePins(
        [
          manifest("@copilotkit/angular", { "@copilotkit/core": "1.69.3" }),
          manifest("@copilotkit/core"),
        ],
        CONFIG,
      ),
    ).toHaveLength(1);
  });
});

describe("findSupersededPublishedPins", () => {
  it("refuses the release that broke every Angular journey", () => {
    // The real sequence: `angular@0.4.0` published pinning `1.69.3`, then the
    // monorepo scope released `1.70.0` without republishing Angular.
    const problems = findSupersededPublishedPins({
      config: CONFIG,
      publishedDependencies: {
        "@copilotkit/angular": {
          dependencies: { "@copilotkit/core": "1.69.3" },
        },
      },
      scope: "monorepo",
      version: "1.70.0",
      workspace: [
        manifest("@copilotkit/angular", { "@copilotkit/core": "workspace:*" }),
        manifest("@copilotkit/core"),
      ],
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@copilotkit/angular");
    expect(problems[0]).toContain("1.69.3");
    expect(problems[0]).toContain("1.70.0");
    expect(problems[0]).toContain("Release scope angular first");
    // The tree still packs an exact version, so releasing Angular from it
    // alone would pin core again. The remedy must name the range change.
    expect(problems[0]).toContain('to "workspace:^"');

    // The same published exact pin, now with registry versions and a tree
    // that packs Angular's core as `^1.70.0`, which only this release
    // satisfies. That shape would otherwise lag as a follow-up, but an exact
    // pin never admits 1.70.0, so a user adding core 1.70.0 still gets 1.69.3
    // under Angular: the split tree OSS-1107 shipped. It must keep blocking.
    const withRegistry = checkSupersededPublishedPins({
      config: CONFIG,
      publishedDependencies: {
        "@copilotkit/angular": {
          dependencies: { "@copilotkit/core": "1.69.3" },
        },
      },
      publishedVersions: { "@copilotkit/core": ["1.69.2", "1.69.3"] },
      scope: "monorepo",
      version: "1.70.0",
      workspace: [
        manifest("@copilotkit/angular", { "@copilotkit/core": "workspace:^" }),
        manifest("@copilotkit/core", {}, { version: "1.70.0" }),
      ],
    });
    expect(withRegistry.followUps).toEqual([]);
    expect(withRegistry.problems).toHaveLength(1);
    expect(withRegistry.problems[0]).toContain("1.69.3");
  });

  it("allows a minor release the published range still admits", () => {
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {
          "@copilotkit/angular": {
            dependencies: { "@copilotkit/core": "^1.70.0" },
          },
        },
        scope: "monorepo",
        version: "1.71.0",
        workspace: [
          manifest("@copilotkit/angular", {
            "@copilotkit/core": "workspace:^",
          }),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toEqual([]);
  });

  it("allows a patch release a published 0.x caret range still admits", () => {
    // `@copilotkit/runtime` crosses scopes into channels through
    // `workspace:^`, which packs as `^0.9.2`. On 0.x a caret pins the minor,
    // so the boundary sits one minor lower than the 1.x cases above.
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {
          "@copilotkit/angular": {
            dependencies: { "@copilotkit/core": "^0.9.2" },
          },
        },
        scope: "monorepo",
        version: "0.9.3",
        workspace: [
          manifest("@copilotkit/angular", {
            "@copilotkit/core": "workspace:^",
          }),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toEqual([]);
  });

  it("refuses a minor release no published 0.x caret range admits", () => {
    const problems = findSupersededPublishedPins({
      config: CONFIG,
      publishedDependencies: {
        "@copilotkit/angular": {
          dependencies: { "@copilotkit/core": "^0.9.2" },
        },
      },
      scope: "monorepo",
      version: "0.10.0",
      workspace: [
        manifest("@copilotkit/angular", {
          "@copilotkit/core": "workspace:^",
        }),
        manifest("@copilotkit/core"),
      ],
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("^0.9.2");
    expect(problems[0]).toContain("0.10.0");
  });

  it("refuses a major release no published caret range admits", () => {
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {
          "@copilotkit/angular": {
            dependencies: { "@copilotkit/core": "^1.70.0" },
          },
        },
        scope: "monorepo",
        version: "2.0.0",
        workspace: [
          manifest("@copilotkit/angular", {
            "@copilotkit/core": "workspace:^",
          }),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toHaveLength(1);
  });

  it("says nothing about a package that is not published yet", () => {
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {},
        scope: "monorepo",
        version: "1.70.0",
        workspace: [
          manifest("@copilotkit/angular", {
            "@copilotkit/core": "workspace:*",
          }),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toEqual([]);
  });

  it("ignores a dependent inside the scope being released", () => {
    // Same-scope packages are republished by this very run, so their published
    // pins are about to be replaced.
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {
          "@copilotkit/runtime": {
            dependencies: { "@copilotkit/core": "1.69.3" },
          },
        },
        scope: "monorepo",
        version: "1.70.0",
        workspace: [
          manifest("@copilotkit/runtime", {
            "@copilotkit/core": "workspace:*",
          }),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toEqual([]);
  });

  it("reads the published range rather than the workspace one", () => {
    // The workspace already carries the fix; the registry still carries the
    // exact pin the last release baked in. Only the second one can break an
    // install today.
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {
          "@copilotkit/angular": {
            dependencies: { "@copilotkit/core": "1.69.3" },
          },
        },
        scope: "monorepo",
        version: "1.70.0",
        workspace: [
          manifest("@copilotkit/angular", {
            "@copilotkit/core": "workspace:^",
          }),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toHaveLength(1);
  });
});

describe("exact-pin classification by semver semantics", () => {
  /** One workspace where angular declares core with the given range. */
  function angularDeclaring(range: string): readonly ScopedManifest[] {
    return [
      manifest("@copilotkit/angular", { "@copilotkit/core": range }),
      manifest("@copilotkit/core"),
    ];
  }

  it.each([
    ["workspace:*", "packs as the exact version in the tree"],
    ["1.69.3", "the literal OSS-1107 shipped"],
    ["=1.69.3", "the same pin, spelled with an operator"],
    ["1.69.3+build.7", "build metadata does not widen a range"],
    ["1.69.3 - 1.69.3", "a range that admits exactly one version"],
  ])('rejects "%s", which %s', (range) => {
    expect(
      findExactCrossScopePins(angularDeclaring(range), CONFIG),
    ).toHaveLength(1);
  });

  it.each([
    ["workspace:^", "packs as a caret range"],
    ["workspace:~", "packs as a tilde range"],
    ["workspace:^1.70.0", "packs as the caret range it carries"],
    ["workspace:~1.70.0", "packs as the tilde range it carries"],
    ["workspace:>=1.70.0", "packs as the floor it carries"],
    [">=1.70.0", "admits every later release"],
    ["^1.70.0", "admits every later minor"],
    ["1.x", "admits every later 1.x"],
  ])('accepts "%s", which %s', (range) => {
    expect(findExactCrossScopePins(angularDeclaring(range), CONFIG)).toEqual(
      [],
    );
  });

  it("leaves a non-semver protocol alone, which is not this rule's business", () => {
    expect(
      findExactCrossScopePins(angularDeclaring("file:../core"), CONFIG),
    ).toEqual([]);
  });
});

describe("optionalDependencies", () => {
  it("reads an optional cross-scope dependency, which npm still resolves", () => {
    // npm installs an optional dependency unless the consumer opts out, so an
    // exact one splits the installed graph like any other.
    const edges = crossScopeEdges(
      [
        manifest(
          "@copilotkit/angular",
          {},
          { optionalDependencies: { "@copilotkit/core": "workspace:*" } },
        ),
        manifest("@copilotkit/core"),
      ],
      CONFIG,
    );

    expect(edges).toHaveLength(1);
    expect(edges[0]?.field).toBe("optionalDependencies");
  });

  it("rejects an exact optional cross-scope pin", () => {
    expect(
      findExactCrossScopePins(
        [
          manifest(
            "@copilotkit/angular",
            {},
            { optionalDependencies: { "@copilotkit/core": "1.69.3" } },
          ),
          manifest("@copilotkit/core"),
        ],
        CONFIG,
      ),
    ).toHaveLength(1);
  });

  it("refuses a release a published optional range has stopped admitting", () => {
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {
          "@copilotkit/angular": published({
            optionalDependencies: { "@copilotkit/core": "1.69.3" },
          }),
        },
        scope: "monorepo",
        version: "1.70.0",
        workspace: [
          manifest(
            "@copilotkit/angular",
            {},
            { optionalDependencies: { "@copilotkit/core": "workspace:^" } },
          ),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toHaveLength(1);
  });
});

describe("published peer and optional ranges reach the registry check", () => {
  it("refuses a release a published peer range has stopped admitting", () => {
    // The edge is declared as a peer dependency. Reading only the published
    // `dependencies` map skipped it and let the release through.
    const problems = findSupersededPublishedPins({
      config: CONFIG,
      publishedDependencies: {
        "@copilotkit/angular": published({
          peerDependencies: { "@copilotkit/core": "1.69.3" },
        }),
      },
      scope: "monorepo",
      version: "1.70.0",
      workspace: [
        manifest(
          "@copilotkit/angular",
          {},
          { peerDependencies: { "@copilotkit/core": "workspace:^" } },
        ),
        manifest("@copilotkit/core"),
      ],
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("peerDependencies");
  });
});

describe("published edges the workspace no longer declares", () => {
  it("refuses a release stranded by a dependency dropped from the tree", () => {
    // The cross-scope dependency was deleted from the workspace before the
    // angular scope republished. The published manifest still carries the old
    // range, and every consumer still resolves it, so the gate has to see it.
    const problems = findSupersededPublishedPins({
      config: CONFIG,
      publishedDependencies: {
        "@copilotkit/angular": published({
          dependencies: { "@copilotkit/core": "1.69.3" },
        }),
      },
      scope: "monorepo",
      version: "1.70.0",
      workspace: [
        // No `@copilotkit/core` entry at all any more.
        manifest("@copilotkit/angular"),
        manifest("@copilotkit/core"),
      ],
    });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@copilotkit/angular");
    expect(problems[0]).toContain("no longer declares");
  });

  it("ignores a published dependency that no release scope publishes", () => {
    expect(
      findSupersededPublishedPins({
        config: CONFIG,
        publishedDependencies: {
          "@copilotkit/angular": published({
            dependencies: { react: "18.0.0" },
          }),
        },
        scope: "monorepo",
        version: "1.70.0",
        workspace: [
          manifest("@copilotkit/angular"),
          manifest("@copilotkit/core"),
        ],
      }),
    ).toEqual([]);
  });
});

/**
 * A dependency scope published ahead of its dependents.
 *
 * `@copilotkit/runtime@1.90.1` shipped declaring `@copilotkit/channels-core`
 * as `^0.12.0`. The tree then moved channels to `0.13.0` and runtime to
 * `workspace:^`. Releasing monorepo first would publish a runtime requiring
 * `^0.13.0` before `0.13.0` exists, which fails every install. Releasing
 * channels first is safe: runtime 1.90.1 keeps resolving `0.12.x`. The gate
 * must allow that order and name monorepo as the follow-up release.
 */
describe("a dependency scope released ahead of its dependents", () => {
  const CHANNELS_FIRST = {
    config: CONFIG,
    publishedDependencies: {
      "@copilotkit/runtime": published({
        dependencies: { "@copilotkit/channels-core": "^0.12.0" },
      }),
    },
    scope: "channels" as const,
    version: "0.13.0",
    workspace: [
      manifest("@copilotkit/runtime", {
        "@copilotkit/channels-core": "workspace:^",
      }),
      manifest("@copilotkit/channels-core", {}, { version: "0.13.0" }),
    ],
    publishedVersions: {
      "@copilotkit/channels-core": ["0.11.0", "0.12.0", "0.12.1"],
    },
  };

  it("allows channels 0.13.0 while published runtime still declares ^0.12.0", () => {
    expect(findSupersededPublishedPins(CHANNELS_FIRST)).toEqual([]);
  });

  it("names the dependent scope that has to be released next", () => {
    const { followUps, problems } =
      checkSupersededPublishedPins(CHANNELS_FIRST);
    expect(problems).toEqual([]);
    expect(followUps).toHaveLength(1);
    expect(followUps[0]).toContain("@copilotkit/runtime");
    expect(followUps[0]).toContain("^0.12.0");
    expect(followUps[0]).toContain("Release scope monorepo next");
  });

  it("still refuses when the published range resolves to no published version", () => {
    // Runtime on npm asks for `^0.12.0`, but no 0.12.x exists on the
    // registry. Its installs are already broken, and this release does not
    // repair them, so the gate must not wave it through as a safe lag.
    const problems = findSupersededPublishedPins({
      ...CHANNELS_FIRST,
      publishedVersions: { "@copilotkit/channels-core": ["0.11.0"] },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("resolves to no published version");
  });

  it("still refuses when the dependent could be released first", () => {
    // The tree packs runtime against `>=0.12.0`, which 0.12.1 on npm already
    // satisfies. Releasing monorepo first is safe, so that is the order.
    const problems = findSupersededPublishedPins({
      ...CHANNELS_FIRST,
      workspace: [
        manifest("@copilotkit/runtime", {
          "@copilotkit/channels-core": "workspace:>=0.12.0",
        }),
        manifest("@copilotkit/channels-core", {}, { version: "0.13.0" }),
      ],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Release scope monorepo first");
  });

  it("still refuses a lagging peer range, which npm will not satisfy alongside the new release", () => {
    // A peer at `^0.12.0` resolves today, but a consumer who installs
    // channels-core 0.13.0 next to it gets an ERESOLVE peer conflict. Only a
    // normal or optional dependency may lag; a peer may not.
    const problems = findSupersededPublishedPins({
      ...CHANNELS_FIRST,
      publishedDependencies: {
        "@copilotkit/runtime": published({
          peerDependencies: { "@copilotkit/channels-core": "^0.12.0" },
        }),
      },
      workspace: [
        manifest(
          "@copilotkit/runtime",
          {},
          { peerDependencies: { "@copilotkit/channels-core": "workspace:^" } },
        ),
        manifest("@copilotkit/channels-core", {}, { version: "0.13.0" }),
      ],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("peerDependencies");
  });

  it("lets a lagging optional range lag like a normal dependency", () => {
    const { followUps, problems } = checkSupersededPublishedPins({
      ...CHANNELS_FIRST,
      publishedDependencies: {
        "@copilotkit/runtime": published({
          optionalDependencies: { "@copilotkit/channels-core": "^0.12.0" },
        }),
      },
      workspace: [
        manifest(
          "@copilotkit/runtime",
          {},
          {
            optionalDependencies: {
              "@copilotkit/channels-core": "workspace:^",
            },
          },
        ),
        manifest("@copilotkit/channels-core", {}, { version: "0.13.0" }),
      ],
    });
    expect(problems).toEqual([]);
    expect(followUps).toHaveLength(1);
  });

  it("counts a deprecated version as resolving, because npm still installs it", () => {
    // `npm view <pkg> versions` lists deprecated versions, and npm installs
    // them with a warning. A range satisfied only by one still resolves, so
    // the dependent is a follow-up rather than a refusal.
    const { followUps, problems } = checkSupersededPublishedPins({
      ...CHANNELS_FIRST,
      // Treat 0.12.0 as the deprecated one: it is still in the list.
      publishedVersions: { "@copilotkit/channels-core": ["0.11.0", "0.12.0"] },
    });
    expect(problems).toEqual([]);
    expect(followUps).toHaveLength(1);
  });

  it("does not count a prerelease as resolving a plain caret range", () => {
    // npm does not match `0.12.1-canary.0` against `^0.12.0`, so a range whose
    // only candidates are prereleases resolves to nothing and is refused.
    const problems = findSupersededPublishedPins({
      ...CHANNELS_FIRST,
      publishedVersions: {
        "@copilotkit/channels-core": ["0.11.0", "0.12.1-canary.0"],
      },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("resolves to no published version");
  });

  it("lets a partial channels publish resume when core is already at 0.13.0", () => {
    // The publisher ships channels-core before channels-intelligence and
    // skips packages already at the target version on retry. A run that died
    // between the two leaves core at 0.13.0 and intelligence at 0.12.x. The
    // retry only publishes intelligence, so core must not block it.
    const config: ReleaseConfig = {
      ...CONFIG,
      scopes: {
        ...CONFIG.scopes,
        channels: {
          packages: [
            "@copilotkit/channels-core",
            "@copilotkit/channels-intelligence",
            "@copilotkit/channels",
          ],
          sharedVersion: true,
          versionSource: "@copilotkit/channels",
        },
      },
    };
    const { followUps, problems } = checkSupersededPublishedPins({
      config,
      publishedDependencies: {
        "@copilotkit/runtime": published({
          dependencies: {
            "@copilotkit/channels-core": "^0.12.0",
            "@copilotkit/channels-intelligence": "^0.12.0",
          },
        }),
      },
      publishedVersions: {
        "@copilotkit/channels-core": ["0.12.0", "0.13.0"],
        "@copilotkit/channels-intelligence": ["0.12.0"],
      },
      scope: "channels",
      version: "0.13.0",
      workspace: [
        manifest("@copilotkit/runtime", {
          "@copilotkit/channels-core": "workspace:^",
          "@copilotkit/channels-intelligence": "workspace:^",
        }),
        manifest("@copilotkit/channels-core", {}, { version: "0.13.0" }),
        manifest(
          "@copilotkit/channels-intelligence",
          {},
          { version: "0.13.0" },
        ),
      ],
    });
    expect(problems).toEqual([]);
    expect(followUps).toHaveLength(2);
    expect(followUps.join("\n")).toContain("@copilotkit/channels-core");
    expect(followUps.join("\n")).toContain("@copilotkit/channels-intelligence");
    for (const followUp of followUps) {
      expect(followUp).toContain("Release scope monorepo next");
    }
  });

  it("still refuses when the registry versions are unknown", () => {
    const { publishedVersions: _omitted, ...withoutVersions } = CHANNELS_FIRST;
    expect(findSupersededPublishedPins(withoutVersions)).toHaveLength(1);
  });
});

describe("registryDependents", () => {
  it("reads every package of every scope left out of the release", () => {
    expect(
      registryDependents({
        community: new Set(),
        config: CONFIG,
        releasing: new Set(["monorepo"]),
      }),
    ).toEqual([
      "@copilotkit/angular",
      "@copilotkit/channels-core",
      "@copilotkit/channels",
    ]);
  });

  /**
   * `@copilotkit/svelte` lives under `community/` and pins the monorepo
   * exactly, by design (pnpm-workspace.yaml). No monorepo version but the
   * pinned one can satisfy that pin, so checking it blocked every monorepo
   * release once svelte 0.1.1 was on npm (1.92.0).
   */
  it("leaves out community packages, which pin published versions exactly", () => {
    expect(
      registryDependents({
        community: new Set(["@copilotkit/angular"]),
        config: CONFIG,
        releasing: new Set(["monorepo"]),
      }),
    ).toEqual(["@copilotkit/channels-core", "@copilotkit/channels"]);
  });
});
