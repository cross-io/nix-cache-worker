import { snowflakeIcon } from "./snowflake";

export const DEFAULT_CACHE_ORIGIN = "https://cache.example.org";
const REPOSITORY_URL = "https://github.com/ihciah/nix-cache-worker";
const BRANDING_URL = "https://github.com/NixOS/branding";
const CC_BY_URL = "https://creativecommons.org/licenses/by/4.0/";

export type Page = {
  title: string;
  styles: string[];
  body: string;
  scripts: string[];
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

/** Plain-text terminal output, wrapped like a terminal would. */
export function outputBlock(output: string): string {
  return `<div class="code"><pre class="output">${escapeHtml(output)}</pre></div>`;
}

/** Plain-text code with a copy button. Focusable so long lines can be scrolled with the keyboard. */
export function codeBlock(code: string, highlights: string[] = []): string {
  const text = highlights.reduce(
    (html, value) => html.replaceAll(escapeHtml(value), (match) => `<mark>${match}</mark>`),
    escapeHtml(code),
  );
  return `<div class="code"><pre tabindex="0">${text}</pre><button class="button" type="button" data-copy hidden>Copy</button></div>`;
}

export function siteFooter(): string {
  const link = (url: string, text: string) => `<a href="${url}" target="_blank" rel="noreferrer">${text}</a>`;
  return `<footer class="site-footer">
    <p>Powered by ${link(REPOSITORY_URL, "NixCacheWorker")}, an independent project.</p>
    <p>Snowflake: ${link(BRANDING_URL, "NixOS Logo")} by Simon Frankau, Tim Cuthbertson, and Daniel Baker, ${link(CC_BY_URL, "CC BY 4.0")}, animated.</p>
  </footer>`;
}

export function renderPage({ title, styles, body, scripts }: Page): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <link rel="icon" href="${snowflakeIcon()}">
${styles.join("\n")}
</head>
<body>
${body}
${scripts.join("\n")}
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
