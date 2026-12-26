<script lang="ts">
  import { createMemories } from "@copilotkit/svelte";

  const memories = createMemories();
  let draft = $state("");
  let submitting = $state(false);

  async function addMemory(event: SubmitEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || submitting) return;
    submitting = true;
    try {
      await memories.addMemory({ content, kind: "topical" });
      draft = "";
    } catch (error) {
      console.error("Failed to add memory", error);
    } finally {
      submitting = false;
    }
  }

  async function removeMemory(id: string) {
    try {
      await memories.removeMemory(id);
    } catch (error) {
      console.error("Failed to remove memory", error);
    }
  }
</script>

<section class="memories">
  <header class="memories-header">
    <div>
      <h2>Memories</h2>
      <p>
        Powered by <code>createMemories()</code> over the core memory store.
      </p>
    </div>
    <button
      type="button"
      class="refresh"
      onclick={() => void memories.refresh()}
      disabled={memories.isLoading}
    >
      {memories.isLoading ? "Loading…" : "Refresh"}
    </button>
  </header>

  {#if !memories.isAvailable}
    <p class="notice">
      This demo runtime has no memory service configured, so the store reports
      the feature as unavailable. The hook still tracks state and mutations in
      apps whose runtime exposes the memory endpoints.
    </p>
  {/if}

  {#if memories.error}
    <p class="error">{memories.error.message}</p>
  {/if}

  <form class="memory-form" onsubmit={addMemory}>
    <input
      bind:value={draft}
      placeholder="Add a memory the assistant should keep…"
      aria-label="Memory content"
    />
    <button type="submit" disabled={!draft.trim() || submitting}>
      {submitting ? "Saving…" : "Add"}
    </button>
  </form>

  <p class="realtime">Realtime status: {memories.realtimeStatus}</p>

  {#if memories.memories.length === 0}
    <p class="empty">No memories yet.</p>
  {:else}
    <ul class="memory-list">
      {#each memories.memories as memory (memory.id)}
        <li>
          <div>
            <p class="memory-content">{memory.content}</p>
            <p class="memory-meta">
              {memory.kind} · {memory.scope}
            </p>
          </div>
          <button
            type="button"
            aria-label={`Remove memory: ${memory.content}`}
            onclick={() => void removeMemory(memory.id)}
          >
            Remove
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .memories {
    flex: 1;
    overflow: auto;
    background: #fff;
    border-radius: 12px;
    border: 1px solid #e2e8f0;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .memories-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
  }

  .memories-header h2 {
    margin: 0;
    font-size: 16px;
    color: #0f172a;
  }

  .memories-header p {
    margin: 4px 0 0;
    font-size: 13px;
    color: #64748b;
  }

  .refresh,
  .memory-form button,
  .memory-list button {
    padding: 6px 12px;
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    background: #fff;
    color: #334155;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .refresh:disabled,
  .memory-form button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .notice,
  .empty,
  .realtime {
    margin: 0;
    font-size: 13px;
    color: #64748b;
  }

  .error {
    margin: 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: #fef2f2;
    color: #b91c1c;
    font-size: 13px;
  }

  .memory-form {
    display: flex;
    gap: 8px;
  }

  .memory-form input {
    flex: 1;
    padding: 8px 12px;
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    font-size: 14px;
  }

  .memory-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .memory-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid #e2e8f0;
    border-radius: 10px;
  }

  .memory-content {
    margin: 0;
    font-size: 14px;
    color: #0f172a;
  }

  .memory-meta {
    margin: 2px 0 0;
    font-size: 12px;
    color: #94a3b8;
  }
</style>
