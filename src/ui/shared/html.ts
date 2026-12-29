export const DEFAULT_CACHE_ORIGIN = "https://cache.example.org";
const REPOSITORY_URL = "https://github.com/ihciah/nix-cache-worker";
// A plain hexagon in the header color, so pinned tabs stay recognizable.
const FAVICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath fill='%233f86b8' d='M8 0l7 4v8l-7 4-7-4V4z'/%3E%3C/svg%3E";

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
export function codeBlock(code: string): string {
  return `<div class="code"><pre tabindex="0">${escapeHtml(code)}</pre><button class="button" type="button" data-copy hidden>Copy</button></div>`;
}

export function siteFooter(): string {
  return `<footer class="site-footer">Powered by <a href="${REPOSITORY_URL}" target="_blank" rel="noreferrer">NixCacheWorker</a></footer>`;
}

export function renderPage({ title, styles, body, scripts }: Page): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <link rel="icon" href="${FAVICON}">
${styles.join("\n")}
</head>
<body>
${body}
${scripts.join("\n")}
</body>
</html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
