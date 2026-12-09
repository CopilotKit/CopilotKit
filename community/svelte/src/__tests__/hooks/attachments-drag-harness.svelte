<script lang="ts">
  import type { AttachmentsConfig } from "@copilotkit/shared";
  import { createAttachments } from "../../hooks/create-attachments.svelte";

  let { config }: { config: AttachmentsConfig } = $props();

  const att = createAttachments({ config: () => config });
  const snapshot = $derived(
    JSON.stringify({
      dragOver: att.dragOver,
      filenames: att.attachments.map((a) => a.filename),
    }),
  );
</script>

<div
  data-testid="zone"
  role="region"
  ondragover={att.handleDragOver}
  ondragleave={att.handleDragLeave}
  ondrop={att.handleDrop}
></div>
<output data-testid="state">{snapshot}</output>
