import coreScript from "./admin/core.html";
import mainScript from "./admin/main.html";
import jobsScript from "./admin/jobs.html";
import adminMotion from "./admin/motion.html";
import packagesScript from "./admin/packages.html";
import rulesScript from "./admin/rules.html";
import adminStyles from "./admin/styles.html";
import baseStyles from "./shared/base.html";
import copyScript from "./shared/copy.html";
import { codeBlock, DEFAULT_CACHE_ORIGIN, renderPage, siteFooter } from "./shared/html";
import motionStyles from "./shared/motion.html";
import { snowflake } from "./shared/snowflake";

const loginView = `<main class="login field" id="login" hidden>
    <div class="wrap">
      <nav class="top-nav"><a class="brand" href="/">Nix Cache Worker</a></nav>
      <div class="hero">
        <form id="loginForm">
          <h1>Admin console</h1>
          <label for="token">Admin token</label>
          <input id="token" type="password" autocomplete="off" required>
          <p class="danger" id="loginError" role="alert"></p>
          <button class="button solid" id="signIn" type="submit">Sign in</button>
          <p class="muted">The token stays in this tab. Closing the tab signs you out.</p>
        </form>
        ${snowflake("assembling")}
      </div>
    </div>
  </main>`;

// Takes the space of the totals until they arrive, so that the navigation below does not move.
const totalsPlaceholder = ["packages", "versions", "pinned", "objects", "indexed"]
  .map((label) => `<div><dt>${label}</dt><dd>&nbsp;</dd></div>`).join("");

const consoleHeader = `<header class="field">
      <div class="wrap">
        <div class="masthead">
          <a class="brand" href="/">${snowflake()}Nix Cache Worker</a>
          <button class="button" id="refresh" type="button">Refresh</button>
          <button class="button" id="runGc" type="button">Run GC</button>
          <button class="button" id="signOut" type="button">Sign out</button>
        </div>
        <dl id="totals">${totalsPlaceholder}</dl>
        <nav class="views" aria-label="Console"><a href="#packages">Packages</a><a href="#policies">Retention rules</a><a href="#publishing">Publishing</a><a href="#jobs">Jobs <span id="jobCount"></span></a></nav>
      </div>
    </header>`;

const packagesView = `<section class="view" id="packages">
        <div class="view-head">
          <h1>Packages</h1>
          <form id="searchForm" role="search">
            <input id="query" type="search" aria-label="Package, version, or tag" placeholder="Package, version, or tag">
            <button class="button" type="submit">Search</button>
          </form>
          <label class="check"><input id="groupByTags" type="checkbox" checked> Group by tags</label>
        </div>
        <div id="packageList"><p class="muted">Loading packages…</p></div>
        <div class="pager">
          <p class="muted" id="packageCount"></p>
          <button class="button" id="clearSearch" type="button" hidden>Clear search</button>
          <button class="button" id="previousPage" type="button" hidden>Previous</button>
          <button class="button" id="nextPage" type="button" hidden>Next</button>
        </div>
      </section>`;

const ruleEditor = `<form id="ruleForm" hidden>
          <h1 id="ruleFormTitle"></h1>
          <div class="sheet">
            <section><h2><label for="ruleName">Name</label></h2><div class="content">
              <input id="ruleName" required maxlength="64" pattern="[A-Za-z0-9._~\\-]+" title="Letters, digits, and . _ ~ - only" aria-describedby="ruleNameHint" autocomplete="off">
              <p class="muted" id="ruleNameHint">Letters, digits, and . _ ~ - only.</p>
            </div></section>
            <section><h2>Versions it applies to</h2><div class="content">
              <p id="noConditions">Every version. Add a condition to narrow it down.</p>
              <div class="rows" id="conditions"></div>
              <button class="button" id="addCondition" type="button">Add condition</button>
            </div></section>
            <section><h2>Counted separately for each</h2><div class="content">
              <p id="noGroupFields">Nothing. All matching versions are counted together.</p>
              <div class="rows" id="groupFields"></div>
              <button class="button" id="addGroupField" type="button">Add field</button>
            </div></section>
            <section><h2>What to keep</h2><div class="content">
              <div class="setting"><label class="check"><input id="lastNEnabled" type="checkbox"> Always keep the newest</label><input id="lastN" type="number" min="0" max="100000" step="1" required aria-label="Versions always kept per group"><span>versions</span></div>
              <div class="setting"><label class="check"><input id="durationDaysEnabled" type="checkbox"> Keep the others for</label><input id="durationDays" type="number" min="0" max="36500" step="1" required aria-label="Days to keep other versions"><span>days</span></div>
              <div class="setting"><label class="check"><input id="capacityVersionsEnabled" type="checkbox"> Remove early beyond the newest</label><input id="capacityVersions" type="number" min="0" max="100000" step="1" required aria-label="Versions allowed per group"><span>versions</span></div>
            </div></section>
            <section><h2>Result</h2><div class="content">
              <div class="rule-text" id="rulePreview" aria-live="polite"></div>
              <p class="danger" id="ruleError" role="alert"></p>
              <div class="actions"><button class="button solid" id="saveRule" type="submit"></button><button class="button" id="cancelRule" type="button">Cancel</button></div>
            </div></section>
          </div>
        </form>`;

const rulesView = `<section class="view" id="policies" hidden>
        <div id="ruleOverview">
          <div class="view-head"><h1>Retention rules</h1><button class="button solid" id="newRule" type="button">New rule</button></div>
          <p class="lead">Rules decide what automatic GC may remove. If several match a version, the longest duration wins and every limit applies. Pinned versions always stay. Versions without their own retention or a matching duration stay for <span id="defaultRetention">the default time</span>.</p>
          <div id="ruleList"><p class="muted">Loading rules…</p></div>
        </div>
        ${ruleEditor}
      </section>`;

const jobsView = `<section class="view" id="jobs" hidden>
        <div class="view-head"><h1>Jobs</h1></div>
        <p class="lead">Jobs remove the files of deleted versions and run GC. They leave this list when they finish. Failed jobs are tried again by <b>Run GC</b> and by every scheduled GC.</p>
        <div id="jobList"><p class="muted">Loading jobs…</p></div>
      </section>`;

function publishingView(origin: string): string {
  const upload = `bin/nix-cache-upload \\
  --to ${origin} \\
  --package acme --version ci-123 --tag channel=main \\
  ./result`;
  const register = `curl -X PUT "${origin}/api/packages/acme/versions/ci-123" \\
  -H "Authorization: Bearer $NIX_CACHE_WRITE_TOKEN" \\
  -H "Content-Type: application/json" \\
  --data '{
    "narinfoKeys": ["abc123.narinfo"],
    "tags": { "channel": "main", "system": "x86_64-linux" },
    "retentionDays": 30
  }'`;
  return `<section class="view" id="publishing" hidden>
        <h1>Publishing from CI</h1>
        <div class="sheet">
          <section><h2>Provide the write token</h2><div class="content">
            <p>Keep it in your CI secret store and expose it to the job, or pass a file with <code>--token-file</code>.</p>
            ${codeBlock("export NIX_CACHE_WRITE_TOKEN=<write-token>")}
          </div></section>
          <section><h2>Upload a build</h2><div class="content">
            <p>The client uploads the files, has them verified, and registers the version. Always publish to this address, even if downloads use an R2 Custom Domain.</p>
            ${codeBlock(upload)}
          </div></section>
          <section><h2>Register without the client</h2><div class="content">
            <p>Only needed for your own integration. <code>tags</code> and <code>retentionDays</code> are optional.</p>
            ${codeBlock(register)}
            <p class="muted">Each request replaces the whole declaration: files and tags you leave out are removed from the version.</p>
          </div></section>
          <section id="settings"><h2>Deployment settings</h2><div class="content">
            <p>These are Worker variables. Change them in your Wrangler configuration and deploy again.</p>
            <dl class="variables">
              <div><dt><code>DEFAULT_RETENTION_DAYS</code></dt><dd>Retention when neither the version nor a rule sets one. Now <span id="retentionSetting">not loaded</span>.</dd></div>
              <div><dt><code>R2_PUBLIC_URL</code></dt><dd>Optional R2 Custom Domain for anonymous downloads.</dd></div>
              <div><dt><code>NIX_PUBLIC_SIGN_KEY</code></dt><dd>Public key shown on the home page.</dd></div>
              <div><dt><code>DEFAULT_STORE_DIR</code><br><code>DEFAULT_PRIORITY</code><br><code>DEFAULT_WANT_MASS_QUERY</code></dt><dd>Values served in <code>nix-cache-info</code>.</dd></div>
            </dl>
          </div></section>
        </div>
      </section>`;
}

const dialog = `<dialog id="dialog" aria-labelledby="dialogTitle">
    <form id="dialogForm" method="dialog">
      <h2 id="dialogTitle"></h2>
      <p id="dialogText"></p>
      <label id="dialogField"><span id="dialogLabel"></span><input id="dialogInput" autocomplete="off"></label>
      <p class="danger" id="dialogError" role="alert"></p>
      <div class="actions"><button class="button solid" id="dialogSubmit" type="submit"></button><button class="button" id="dialogCancel" type="button">Cancel</button></div>
    </form>
  </dialog>`;

export function adminPage(publicOrigin = DEFAULT_CACHE_ORIGIN): Response {
  const body = `  <noscript><p class="wrap">The admin console needs JavaScript.</p></noscript>
  ${loginView}
  <div id="console" hidden>
    ${consoleHeader}
    <main class="wrap">
      ${packagesView}
      ${rulesView}
      ${publishingView(publicOrigin)}
      ${jobsView}
    </main>
    <div class="status" role="status"><div class="wrap" id="status" hidden><p id="statusText"></p><button class="button" id="dismissStatus" type="button">Dismiss</button></div></div>
  </div>
  ${siteFooter()}
  ${dialog}`;

  return renderPage({
    title: "Admin console · Nix Cache Worker",
    styles: [baseStyles, adminStyles, motionStyles, adminMotion],
    body,
    scripts: [copyScript, coreScript, packagesScript, rulesScript, jobsScript, mainScript],
  });
}
