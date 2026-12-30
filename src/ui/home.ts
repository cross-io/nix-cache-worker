import homeStyles from "./home.styles.html";
import baseStyles from "./shared/base.html";
import copyScript from "./shared/copy.html";
import { codeBlock, DEFAULT_CACHE_ORIGIN, escapeHtml, outputBlock, renderPage, siteFooter } from "./shared/html";
import motionStyles from "./shared/motion.html";
import { snowflake } from "./shared/snowflake";

function normalizeOrigin(value: string | undefined): string | undefined {
  const candidate = value?.trim();
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** The address as a heading that wraps at dots before it breaks inside a label. */
function addressHeading({ protocol, host }: URL): string {
  return `<h1 class="address"><span class="scheme">${protocol}//</span>${escapeHtml(host).replaceAll(".", ".<wbr>")}</h1>`;
}

function fact(name: string, value: string, note = "", copyable = true): string {
  const copy = copyable ? `<button class="button" type="button" data-copy="${escapeHtml(value)}" hidden>Copy</button>` : "";
  return `<div><dt>${name}</dt><dd><code>${escapeHtml(value)}</code><small>${note}</small></dd>${copy}</div>`;
}

function moduleSnippet(origin: string, signingKey: string): string {
  return `nix.settings = {
  substituters = lib.mkForce [
    "https://cache.nixos.org"
    "${origin}"
  ];
  trusted-public-keys = lib.mkForce [
    "cache.nixos.org-1:<existing-cache-key>"
    "${signingKey}"
  ];
};`;
}

function tokenSection(hostname: string): string {
  return `<section><h2>Read token</h2><div class="content">
        <p>This cache only answers requests that carry a read token. Ask its operator for one and add it to <code>/etc/nix/netrc</code>, the file Nix reads by default.</p>
        ${codeBlock(`machine ${hostname}\nlogin nix\npassword <read-token>`)}
        <p class="muted">The token is the password. The login name is ignored.</p>
      </div></section>`;
}

export function homePage(
  publicSigningKey?: string,
  publicOrigin = DEFAULT_CACHE_ORIGIN,
  readToken?: string,
  r2PublicOrigin?: string,
): Response {
  const workerOrigin = normalizeOrigin(publicOrigin) ?? DEFAULT_CACHE_ORIGIN;
  // A public bucket domain cannot enforce the read token, so it is only advertised without one.
  const directOrigin = readToken ? undefined : normalizeOrigin(r2PublicOrigin);
  const origin = directOrigin ?? workerOrigin;
  const url = new URL(origin);
  const signingKey = publicSigningKey || `${url.host}:<public-signing-key>`;
  const accessNote = readToken
    ? "Reads need a token, which this address checks."
    : directOrigin
      ? "No token needed. Downloads come straight from R2 storage."
      : "No token needed. Downloads are redirected to R2 storage.";
  const keyNote = publicSigningKey
    ? "Packages are signed by whoever publishes them, not by this server."
    : "This deployment has not published its key. Ask its operator for it.";

  const body = `  <header class="field">
    <div class="wrap">
      <nav class="top-nav"><a class="brand" href="/">Nix Cache Worker</a><a href="/admin">Admin console</a></nav>
      <div class="hero">
        <div>
          ${addressHeading(url)}
          <p class="intro">A binary cache for Nix. Add it to your configuration and Nix downloads finished builds from here instead of compiling them.</p>
        </div>
        ${snowflake("assembling")}
      </div>
      <dl class="facts">
        ${fact("Substituter", origin, accessNote)}
        ${fact("Public key", signingKey, keyNote, Boolean(publicSigningKey))}
      </dl>
    </div>
  </header>
  <main class="wrap guide">
    <div class="sheet">
      <section><h2>NixOS and nix-darwin</h2><div class="content">
        <p>Add this to a module and rebuild. It keeps <code>cache.nixos.org</code> and puts this cache next to it.</p>
        ${codeBlock(moduleSnippet(origin, signingKey), [`"${origin}"`, `"${signingKey}"`])}
        <p>Replace <code>&lt;existing-cache-key&gt;</code> with the <code>cache.nixos.org</code> key you already trust.</p>
        <p class="muted"><code>lib.mkForce</code> makes these lists final. If you use other caches, add them here too.</p>
      </div></section>
      ${readToken ? tokenSection(url.hostname) : ""}
      <section><h2>Check that it works</h2><div class="content">
        <p>Build as usual. When a path comes from this cache, Nix says so:</p>
        ${outputBlock(`copying path '/nix/store/…-hello-2.12.1' from '${origin}'...`)}
        <p class="muted">If Nix skips the cache, compare the public key above with your <code>trusted-public-keys</code>. Paths signed by an unknown key are ignored.</p>
      </div></section>
    </div>
  </main>
  ${siteFooter()}`;

  return renderPage({
    title: `${url.host} · Nix binary cache`,
    styles: [baseStyles, homeStyles, motionStyles],
    body,
    scripts: [copyScript],
  });
}
