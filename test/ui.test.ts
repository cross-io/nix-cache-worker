import { describe, expect, it } from "vitest";
import { adminPage } from "../src/ui/admin";
import { homePage } from "../src/ui/home";

function scriptsOf(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
}

describe("both pages", () => {
  const pages = { home: () => homePage(), admin: () => adminPage() };

  it.each(Object.entries(pages))("%s credits the snowflake and loads nothing from other origins", async (_name, page) => {
    const html = await page().text();
    expect(html).toContain("Simon Frankau, Tim Cuthbertson, and Daniel Baker");
    expect(html).toContain("https://creativecommons.org/licenses/by/4.0/");
    expect(html).not.toMatch(/\ssrc=|@import|url\(["']?https?:/);
  });

  it.each(Object.entries(pages))("%s animates only when reduced motion is not requested", async (_name, page) => {
    const styles = [...(await page().text()).matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
    const motion = /\n  @media \(prefers-reduced-motion: no-preference\) \{\n[\s\S]*?\n  \}\n/g;
    expect(styles.join("")).toMatch(motion);
    expect(styles.join("").replace(motion, "")).not.toMatch(/animation|@keyframes|view-transition|transition(?!: \w+ 0s )/);
  });
});

describe("home page", () => {
  it("recommends the R2 Custom Domain when reads are anonymous", async () => {
    const response = homePage("", "https://cache.test", "", "https://r2.test");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("cache.nixos.org");
    expect(html).toContain("&quot;https://r2.test&quot;");
    expect(html).toContain("Downloads come straight from R2 storage");
    expect(html).toContain("r2.test:&lt;public-signing-key&gt;");
    expect(html).not.toContain("netrc");
  });

  it("uses the Worker when no R2 Custom Domain is configured", async () => {
    const html = await homePage("cache.test-1:key", "https://cache.test").text();
    expect(html).toContain("&quot;https://cache.test&quot;");
    expect(html).toContain("cache.test-1:key");
    expect(html).toContain("Downloads are redirected to R2 storage");
  });

  it("stays on the Worker and documents the token when READ_TOKEN is configured", async () => {
    const html = await homePage("", "https://cache.test:8443", "read-secret", "https://r2.test").text();
    expect(html).toContain("&quot;https://cache.test:8443&quot;");
    expect(html).not.toContain("r2.test");
    expect(html).not.toContain("read-secret");
    // netrc entries match the host name without a port.
    expect(html).toContain("machine cache.test\nlogin nix\npassword &lt;read-token&gt;");
  });

  it("ignores an unusable R2 URL and escapes configured values", async () => {
    const html = await homePage("\"><img src=x>", "https://cache.test", "", "javascript:alert(1)").text();
    expect(html).toContain("&quot;https://cache.test&quot;");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("<img");
  });
});

describe("admin page", () => {
  it("shows commands for the serving origin with intact line continuations", async () => {
    const html = await adminPage("https://cache.test").text();
    expect(html).toContain("--to https://cache.test \\\n");
    expect(html).toContain("https://cache.test/api/packages/acme/versions/ci-123&quot; \\\n");
  });

  it("keeps the token out of persistent storage and avoids native prompts and HTML parsing", async () => {
    const scripts = scriptsOf(await adminPage().text()).join("\n");
    expect(scripts).toContain("sessionStorage.setItem");
    for (const forbidden of [/localStorage/, /document\.cookie/, /\b(confirm|prompt)\(/, /innerHTML|insertAdjacentHTML/]) {
      expect(scripts).not.toMatch(forbidden);
    }
  });

  it("defines every element the scripts look up exactly once", async () => {
    const html = await adminPage().text();
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    const lookups = [...scriptsOf(html).join("\n").matchAll(/\$\("([^"]+)"\)/g)].map((match) => match[1]);
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.filter((id) => !ids.includes(id))).toEqual([]);
  });

  it("contains scripts that parse", async () => {
    const scripts = scriptsOf(await adminPage().text());
    expect(scripts).toHaveLength(7);
    for (const script of scripts) expect(() => new Function(script)).not.toThrow();
  });
});
