<script lang="ts">
  import {
    CopilotSidebar,
    configureSuggestions,
    connectAgentContext,
    registerDefaultToolCallRenderer,
    registerFrontendTools,
    type JsonSerializable,
    type RenderToolProps,
  } from "@copilotkit/svelte";
  import WorldCanvas from "./WorldCanvas.svelte";
  import { world, MAX_OBJECTS } from "./world-store.svelte";
  import { worldTools } from "./world-tools";
  import { WORLD_SHAPE_LABELS } from "./world";

  registerFrontendTools(worldTools);

  // Every world tool returns a human-readable sentence, so one fallback
  // renderer covers the whole scene-building flow.
  registerDefaultToolCallRenderer({
    render: (props: RenderToolProps) => {
      if (props.status !== "complete") {
        const shape =
          typeof props.parameters.shape === "string"
            ? props.parameters.shape
            : undefined;
        return shape ? `Building ${shape}…` : `Building the world…`;
      }
      return props.result;
    },
  });

  // The agent reads this snapshot before each turn, so ids and positions it
  // created earlier stay addressable for move/remove calls.
  connectAgentContext({
    description:
      "Live Three.js world snapshot. `objects` lists each mesh with id, label, shape, color, position, rotation, and scale; the ground is y=0. `environment` has background, fog, and ground. `selectedId` is the object the user last clicked. Use these ids for moveShape and removeShape.",
    get value(): JsonSerializable {
      return world.snapshot() as unknown as JsonSerializable;
    },
  });

  configureSuggestions({
    suggestions: [
      {
        title: "Build a solar system",
        message:
          "Build a small solar system: a big yellow sun in the middle and five planets of different colors orbiting at different distances. Keep everything on or near the ground plane.",
      },
      {
        title: "Neon city block",
        message:
          "Create a neon city block with six glowing towers of different heights, dark blue and magenta colors, and a dark background.",
      },
      {
        title: "Surprise me",
        message:
          "Build a playful abstract sculpture garden with seven shapes, bright colors, and varied sizes.",
      },
    ],
  });

  function removeObject(id: string, event: MouseEvent): void {
    event.stopPropagation();
    world.removeObject(id);
  }
</script>

<div class="stage">
  <WorldCanvas />

  <header class="hero">
    <p class="eyebrow">CopilotKit Svelte · 3D world variant</p>
    <h1>Build a world by talking</h1>
    <p class="subtitle">
      The agent calls frontend tools that add, move, and remove Three.js
      meshes. Every change shows up live in the canvas.
    </p>
  </header>

  <aside class="scene-panel">
    <div class="panel-header">
      <div>
        <h2>Scene</h2>
        <p>{world.count} / {MAX_OBJECTS} objects</p>
      </div>
      <div class="panel-actions">
        <button type="button" onclick={() => world.resetWorld()}>
          Reset
        </button>
        <button
          type="button"
          class="danger"
          disabled={world.count === 0}
          onclick={() => world.clearWorld()}
        >
          Clear
        </button>
      </div>
    </div>

    <ul class="object-list">
      {#each world.objects as object (object.id)}
        <li class:selected={world.selectedId === object.id}>
          <button
            type="button"
            class="object-select"
            onclick={() => world.select(object.id)}
          >
            <span
              class="swatch"
              style:background={object.color}
              aria-hidden="true"
            ></span>
            <span class="object-meta">
              <strong>{object.label}</strong>
              <span>
                {WORLD_SHAPE_LABELS[object.shape]} · {object.id}
              </span>
            </span>
          </button>
          <button
            type="button"
            class="object-remove"
            aria-label={`Remove ${object.label}`}
            onclick={(event) => removeObject(object.id, event)}
          >
            ×
          </button>
        </li>
      {:else}
        <li class="empty">
          The world is empty. Ask the copilot to add a shape.
        </li>
      {/each}
    </ul>

    <div class="toggles">
      <label>
        <input
          type="checkbox"
          checked={world.environment.fog}
          onchange={(event) =>
            world.setEnvironment({ fog: event.currentTarget.checked })}
        />
        Fog
      </label>
      <label>
        <input
          type="checkbox"
          checked={world.environment.ground}
          onchange={(event) =>
            world.setEnvironment({ ground: event.currentTarget.checked })}
        />
        Ground
      </label>
    </div>
  </aside>

  <div class="tool-hint">
    <span>Try:</span>
    <code>build a ring of pink toruses</code>
    <code>move obj-4 up two units</code>
    <code>make the background deep purple</code>
  </div>

  <CopilotSidebar
    defaultOpen={true}
    width="420px"
    welcomeScreen={true}
    labels={{ modalHeaderTitle: "World builder" }}
  />
</div>

<style>
  .stage {
    position: relative;
    width: 100vw;
    height: 100vh;
    overflow: hidden;
    background: #0b1220;
  }

  .hero {
    position: absolute;
    top: 24px;
    left: 24px;
    z-index: 10;
    max-width: 420px;
    pointer-events: none;
  }

  .eyebrow {
    margin: 0;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: #38bdf8;
  }

  .hero h1 {
    margin: 8px 0 0;
    font-size: 30px;
    line-height: 1.1;
    letter-spacing: -0.03em;
    color: #f8fafc;
  }

  .subtitle {
    margin: 10px 0 0;
    font-size: 13px;
    line-height: 1.55;
    color: #94a3b8;
  }

  .scene-panel {
    position: absolute;
    top: 200px;
    left: 24px;
    z-index: 10;
    width: 300px;
    max-height: calc(100vh - 320px);
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 16px;
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 16px;
    background: rgba(8, 15, 28, 0.78);
    backdrop-filter: blur(14px);
    box-shadow: 0 18px 40px rgba(2, 6, 23, 0.45);
  }

  .panel-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .panel-header h2 {
    margin: 0;
    font-size: 14px;
    color: #e2e8f0;
  }

  .panel-header p {
    margin: 3px 0 0;
    font-size: 11px;
    color: #64748b;
  }

  .panel-actions {
    display: flex;
    gap: 6px;
  }

  .panel-actions button {
    padding: 5px 10px;
    border: 1px solid rgba(148, 163, 184, 0.3);
    border-radius: 8px;
    background: transparent;
    color: #cbd5e1;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }

  .panel-actions button:hover:not(:disabled) {
    background: rgba(148, 163, 184, 0.15);
  }

  .panel-actions button.danger {
    color: #fca5a5;
    border-color: rgba(248, 113, 113, 0.4);
  }

  .panel-actions button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .object-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    overflow-y: auto;
    min-height: 40px;
  }

  .object-list li {
    display: flex;
    align-items: stretch;
    border: 1px solid transparent;
    border-radius: 10px;
    background: rgba(30, 41, 59, 0.55);
  }

  .object-list li.selected {
    border-color: rgba(56, 189, 248, 0.65);
    background: rgba(14, 116, 144, 0.25);
  }

  .object-list li.empty {
    padding: 12px;
    font-size: 12px;
    color: #64748b;
    background: transparent;
  }

  .object-select {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 0;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }

  .swatch {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    flex-shrink: 0;
    box-shadow: 0 0 10px currentColor;
  }

  .object-meta {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .object-meta strong {
    font-size: 12px;
    color: #e2e8f0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .object-meta span {
    font-size: 10px;
    color: #64748b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .object-remove {
    width: 32px;
    border: 0;
    background: transparent;
    color: #64748b;
    font-size: 16px;
    cursor: pointer;
  }

  .object-remove:hover {
    color: #fca5a5;
  }

  .toggles {
    display: flex;
    gap: 14px;
    padding-top: 8px;
    border-top: 1px solid rgba(148, 163, 184, 0.16);
    font-size: 12px;
    color: #94a3b8;
  }

  .toggles label {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
  }

  .toggles input {
    accent-color: #38bdf8;
  }

  .tool-hint {
    position: absolute;
    left: 24px;
    bottom: 24px;
    z-index: 10;
    max-width: min(640px, calc(100vw - 48px));
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 12px;
    background: rgba(8, 15, 28, 0.72);
    backdrop-filter: blur(10px);
    font-size: 11px;
    color: #64748b;
  }

  .tool-hint code {
    padding: 3px 8px;
    border-radius: 999px;
    background: rgba(30, 41, 59, 0.9);
    color: #7dd3fc;
    font-size: 11px;
  }

  @media (max-width: 900px) {
    .scene-panel {
      display: none;
    }

    .hero {
      max-width: calc(100vw - 48px);
    }
  }
</style>
