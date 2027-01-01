import hljs from "highlight.js";

const LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  md: "markdown",
  py: "python",
  rb: "ruby",
  rs: "rust",
  "c++": "cpp",
  cs: "csharp",
  "c#": "csharp",
  html: "xml",
  svg: "xml",
};

const EXTENSION_BY_LANGUAGE: Record<string, string> = {
  bash: "sh",
  c: "c",
  cpp: "cpp",
  csharp: "cs",
  css: "css",
  diff: "diff",
  go: "go",
  graphql: "graphql",
  java: "java",
  javascript: "js",
  json: "json",
  kotlin: "kt",
  less: "less",
  lua: "lua",
  markdown: "md",
  php: "php",
  plaintext: "txt",
  python: "py",
  ruby: "rb",
  rust: "rs",
  scss: "scss",
  sql: "sql",
  swift: "swift",
  typescript: "ts",
  xml: "xml",
  yaml: "yml",
};

function normalizeLanguage(lang: string | undefined): string | undefined {
  const cleaned = lang?.trim().toLowerCase().split(/\s+/)[0];
  if (!cleaned) return undefined;
  return Object.hasOwn(LANGUAGE_ALIASES, cleaned)
    ? LANGUAGE_ALIASES[cleaned]
    : cleaned;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Highlights a fenced code block. Unknown languages fall back to automatic
 * detection so highlighting still works when the fence is missing a language.
 */
export function highlightCode(code: string, lang?: string): string {
  const language = normalizeLanguage(lang);
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    if (code.trim().length > 0) {
      return hljs.highlightAuto(code).value;
    }
  } catch {
    // Fall through to escaped plain text on any highlighter failure.
  }
  return escapeHtml(code);
}

export function getLanguageLabel(lang?: string): string {
  return normalizeLanguage(lang) ?? "text";
}

export function getDownloadFilename(lang?: string): string {
  const language = normalizeLanguage(lang);
  const extension =
    language && Object.hasOwn(EXTENSION_BY_LANGUAGE, language)
      ? EXTENSION_BY_LANGUAGE[language]
      : "txt";
  return `code.${extension}`;
}
