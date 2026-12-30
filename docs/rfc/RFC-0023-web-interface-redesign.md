# RFC-0023: web interface redesign

- Status: Implemented
- Date: 2026-12-29

## Context

The home page and the admin console were built feature by feature. They share
a dark, card-heavy style in which decoration competes with the few values a
reader needs, and the console has several interaction problems:

- deleting a version goes through `confirm()` and `prompt()`, and the queued
  job is never followed to its result;
- every action rebuilds the table and collapses whatever the operator opened;
- expansion state is inferred from button text and is not exposed to assistive
  technology;
- the packages API is paginated, but only its first page is reachable;
- all feedback is written above the package list, out of sight of the
  retention rules;
- the reason a version is kept or about to be removed is not shown, although
  the API already returns it;
- only a dark theme exists.

Both pages are single template strings with inline CSS and JavaScript, and
duplicate their helpers and color tokens. Escaping inside those strings is easy
to get wrong: the documented registration command lost its line continuations.

## Goals and non-goals

- Give both pages one restrained visual system with light and dark themes.
- Lead the home page with the cache address and signing key.
- Fix the interaction problems listed above.
- Split the UI into modules with shared helpers and styles.

This change does not alter any HTTP API, D1 schema, retention or GC semantics,
authentication rule, or Nix cache behavior. It adds no dependency, build step,
frontend framework, or external asset.

## Design

### Visual system

One flat field of ice blue opens every page and carries the Nix snowflake in
white. On the home and login pages the field is large: a heading on the left,
the snowflake on the right. In the console it holds the cache totals and the
view navigation, and the snowflake sits beside the product name. Everything
below the field uses neutral text on a plain background, separated by spacing
and thin rules rather than nested cards. Red is reserved for versions that the
next GC run would remove, destructive actions, and errors. The theme follows
`prefers-color-scheme`. Only system fonts are used.

### Snowflake

The snowflake is the NixOS logomark by Simon Frankau, Tim Cuthbertson, and
Daniel Baker, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Its geometry is
taken from [NixOS/branding](https://github.com/NixOS/branding), which replaced
the archived `nixos-artwork` repository, and is written as inline SVG in
`src/ui/shared/snowflake.ts`. Every page credits the authors, links the
license, states that the logo is animated, and says that this is an
independent project.

The branding guide shapes its use. It requires at least 24 px of height and
clear space of a quarter of the height, flat color for the white variant, and
no rotation, mirroring, cropping, or similarly colored background. The pages
therefore use the white variant on the blue field, and the blue gradient only
as the favicon. The snowflake never spins or bleeds off an edge.

### Motion

Motion has a purpose or is left out:

| Motion | Purpose |
|---|---|
| On a first visit, six lambdas slide together into the snowflake | Shows what a binary cache does: put together ready-made parts |
| The snowflake moves between its place on the home or login page and its place in the console | Connects the pages |
| Light passes through the lambdas while the console waits for the server or a job | Shows that work is running; quick requests end before it starts |
| The navigation marker slides, and views fade in | Shows where the view changed |
| Opened packages, groups, and files unfold, and retention bars fill | Shows where the content came from |
| A changed version or rule is highlighted, and `Running` jobs (RFC-0032) pulse | Shows what changed or is still pending |
| The dialog and the status bar move in, and a copied value gets a check mark | Draws attention to an answer |

All motion is CSS inside one `prefers-reduced-motion: no-preference` block per
style sheet, and uses two shared durations. It never delays an action: controls
work while something moves. Only the snowflake takes part in a page transition,
because a browser blocks input to everything that does. Content that a refresh
recreates or a view shows again does not animate again, and a highlight resumes
from its age. Page transitions and the sliding marker need recent browsers;
others change without motion.

### Home page

The heading is the substituter URL itself, followed by the public signing key;
both can be copied. The guide then covers the NixOS and nix-darwin module and
how to confirm that the cache is used. When `READ_TOKEN` is configured, the
guide states that a token is required and shows the `netrc` entry. The choice
between the Worker origin and `R2_PUBLIC_URL` is unchanged.

### Admin console

The console has three views, selected by the URL fragment: packages, retention
rules, and publishing. RFC-0032 adds a fourth for unfinished jobs. Existing fragments keep working. Cache totals, refresh,
and GC stay available in every view.

- **Packages.** Packages, tag groups, and file lists are disclosure buttons
  with `aria-expanded`. Expansion and keyboard focus survive a refresh. A
  package or tag group that is the only one opens by default, as do search
  results. Pagination uses the `limit` reported by the API.
- **Retention.** Each version shows why it is kept (`pinned`, or among the
  newest in its group), or how much of its retention is left, with a bar for
  the remaining share. Versions the next GC run would remove are red and say
  whether they expired or exceed a capacity. Package headings count them.
- **Version actions.** Retention, pin, and delete act on one version. Editing
  retention, deleting a version, and deleting a rule use a modal `<dialog>`
  that reports errors in place. Deletion still requires a reason. The console
  then polls the job with the same bounds as manual GC and reports success,
  failure, or that the job continues in the background. A version runs one
  action at a time; its other actions are disabled meanwhile.
- **Rules.** Rules are described in sentences. In the editor, negation is part
  of the operator (`is`, `is not`), which maps to the existing `operator` and
  `negate` fields.
- **Feedback.** One status bar stays in view until it is dismissed or replaced.
  A form cannot be edited, resubmitted, or left while its request is pending. A
  confirmed change is shown at once from the response, and the data that depends
  on it reloads in the background, so a slow or failed reload neither blocks the
  form nor brings back the old state.
- **Session.** The token stays in `sessionStorage`. A `Sign out` control clears
  it. A restored token opens the console frame at once, and the first data
  requests check it. A `401` or `403` returns to the login form; other failures
  no longer discard the token. A session ends by reloading the page, so requests
  that are still running cannot affect the next one.

This supersedes the presentation, but not the data, described in RFC-0007,
RFC-0008, RFC-0009, RFC-0011, RFC-0013, and RFC-0015: the single-column
sections, the `aria-pressed` grouping button, expansion reset on re-render, and
the `persistent` label.

### Modules

`src/ui/home.ts` and `src/ui/admin.ts` keep producing the responses and own the
markup. Styles and client scripts live in `.html` partials, which Wrangler
bundles as text by default, so they are plain CSS and JavaScript without
template-string escaping. Shared helpers and base styles are used by both
pages.

## Invariants and security

- The admin token is only kept in memory and same-origin `sessionStorage`, and
  is only sent in the `Authorization` header.
- Values returned by the API are inserted as text nodes or attributes, never
  parsed as HTML. Server-rendered values are HTML-escaped.
- Deleting a pinned version still requires explicit confirmation and a reason.
- Token examples on both pages are placeholders.

## Compatibility and migration

No migration, configuration, or API change is required. `/`, `/admin`, and
their fragments keep their addresses.

## Acceptance tests

- The home page uses `R2_PUBLIC_URL` only when no read token is configured, and
  documents the token otherwise.
- Configured values are HTML-escaped.
- `/admin` never references `localStorage` or cookies and contains no
  `confirm()` or `prompt()` calls.
- Every element ID used by the console scripts exists in the markup, and the
  scripts parse.
- Both pages are usable at desktop and phone widths, in both themes, and with
  only a keyboard.
- Both pages credit the snowflake, and load nothing from other origins.
- Nothing animates when reduced motion is requested.
- Empty, long-name, many-version, expired, over-capacity, deleting, and failed
  states are legible.

## Implementation notes

Implemented in `src/ui` with contract tests in `test/ui.test.ts`. Search and
pagination reload only the package list, because the overview and the rules do
not depend on them. Interaction, keyboard, theme, and layout checks were run in
Chrome against local D1 databases with seeded data.

Two API behaviors stayed visible in the console and were out of scope: saving a
rule under a name that is already used returned a generic `500`, and deleting a
version that was stuck in `registering` was rejected with `409`. RFC-0032 covers
the console after both were resolved.
