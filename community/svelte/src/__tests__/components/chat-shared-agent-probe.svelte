<script lang="ts">
  import { createAgent } from "../../hooks";

  const handle = createAgent({ agentId: "default" });
</script>

<output data-testid="probe-count">{handle.messages.length}</output>
