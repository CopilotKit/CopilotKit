# Generative UI prompt spec

Changes to `prompt-spec.ts` change the generative UI prompts measured by
[`tools/genui-eval`](../../../../tools/genui-eval/README.md). Before editing it,
read [`tools/genui-eval/AGENTS.md`](../../../../tools/genui-eval/AGENTS.md) and
follow its evaluation loop and constraints:

- accept a change only if no model gets worse on the held-out totals and each
  rendered guide grows by at most 10% in tokens;
- do not read `tools/genui-eval/cases/heldout.jsonl`, change the A2UI protocol,
  or edit cases or scoring to make a number go up.
