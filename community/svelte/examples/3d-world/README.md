# 3D world builder example

A variant of the [chat demo](../demo) where the copilot builds a live
[Three.js](https://threejs.org/) scene instead of answering in text alone.

The agent calls Svelte frontend tools that add, move, remove, and restyle
meshes. Tool handlers write to a runes store, and a single `$effect` syncs that
store into the imperative Three.js scene, so every tool result appears on the
canvas immediately.

## Run it

```bash
pnpm install
cp .env.example .env.local
# add OPENAI_API_KEY, ANTHROPIC_API_KEY, or GOOGLE_API_KEY
pnpm dev
```

Open the printed URL (usually <http://localhost:5173>) and ask:

- "Build a small solar system with a yellow sun and five planets."
- "Create a neon city block with six towers."
- "Move obj-4 up two units and make it purple."
- "Clear the world and build a ring of pink toruses."

You can also drag to orbit, scroll to zoom, click a shape to select it, and use
the scene panel to remove objects, reset the starter scene, or toggle fog and
ground. The scene panel is a manual surface over the same functions the tools
call.

## What it demonstrates

| Piece | Where |
| --- | --- |
| Batch tool registration with Zod schemas | [`src/lib/world-tools.ts`](src/lib/world-tools.ts) |
| Tool handlers mutating reactive state | [`src/lib/world-store.svelte.ts`](src/lib/world-store.svelte.ts) |
| Agent context carrying the scene snapshot | [`src/lib/WorldExperience.svelte`](src/lib/WorldExperience.svelte) |
| Fallback renderer for tool-call rows | [`src/lib/WorldExperience.svelte`](src/lib/WorldExperience.svelte) |
| Reactive Three.js rendering | [`src/lib/WorldCanvas.svelte`](src/lib/WorldCanvas.svelte) |
| Runtime and system prompt | [`src/lib/server/runtime.ts`](src/lib/server/runtime.ts) |

### Tools

`registerFrontendTools(worldTools)` registers one list:

- `addShape` — add a primitive with color, label, position, scale, rotation.
- `removeShape` — remove by id or label.
- `moveShape` — move by id or label.
- `setWorldEnvironment` — background, fog, ground.
- `clearWorld` / `resetWorld` — wipe or restore the starter scene.

Every handler returns a short sentence, so `registerDefaultToolCallRenderer`
can paint all tool rows with one renderer.

### Scene sync

`WorldCanvas` owns the renderer, camera, lights, and ground. A `$effect` reads
`world.objects`, `world.environment`, and `world.selectedId`, then:

- creates a mesh when an id appears,
- updates color, rotation, target position, and target scale,
- removes and disposes a mesh when an id disappears,
- lerps position and scale in the animation loop so edits glide.

Selection is bidirectional: clicking a mesh in the canvas updates
`selectedId`, and clicking a row in the scene panel highlights the mesh with a
stronger emissive color.

## Limits

- The demo runtime has no persistence; reloading resets the scene.
- Scenes are capped at 80 objects to keep runaway tool loops bounded.
- The model sees the scene through agent context, not a screenshot. It cannot
  inspect lighting or framing.
- `@copilotkit/runtime` is pinned to `1.87.1` to match the Svelte package.
