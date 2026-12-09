<script lang="ts">
  import SvelteMarkdown from "@humanspeak/svelte-markdown";
  import CodeBlock from "./markdown/CodeBlock.svelte";
  import CodeSpan from "./markdown/CodeSpan.svelte";
  import Table from "./markdown/Table.svelte";
  import TableHead from "./markdown/TableHead.svelte";
  import TableBody from "./markdown/TableBody.svelte";
  import TableRow from "./markdown/TableRow.svelte";
  import TableCell from "./markdown/TableCell.svelte";

  let {
    content = "",
  }: {
    content?: string;
  } = $props();

  // Renderers emit the same `data-streamdown` attributes as the React package so
  // the shared stylesheet in `globals.css` styles both implementations alike.
  const renderers = {
    code: CodeBlock,
    codespan: CodeSpan,
    table: Table,
    tablehead: TableHead,
    tablebody: TableBody,
    tablerow: TableRow,
    tablecell: TableCell,
  };
</script>

<SvelteMarkdown source={content} streaming={true} {renderers} />
