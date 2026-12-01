/**
 * Tests for the HTML→text reducer. Run: bun test
 * These exist because extraction bugs are silent — you only notice months
 * later when a report quotes a nav menu as if it were prose.
 */

import { describe, expect, test } from "bun:test";
import { decodeEntities, htmlToText } from "./fetch.ts";

describe("decodeEntities", () => {
  test("named entities", () => {
    expect(decodeEntities("A &amp; B &mdash; C")).toBe("A & B — C");
  });
  test("numeric and hex", () => {
    expect(decodeEntities("&#8212;&#x2014;")).toBe("——");
  });
  test("leaves unknown entities alone", () => {
    expect(decodeEntities("&notarealentity;")).toBe("&notarealentity;");
  });
});

describe("htmlToText", () => {
  test("drops script, style and page furniture", () => {
    const html = `
      <header><nav><a href="/x">Home</a></nav></header>
      <script>var tracking = "noise";</script>
      <style>.a{color:red}</style>
      <main><p>Real prose survives.</p></main>
      <footer>Copyright 2026</footer>`;
    const out = htmlToText(html);
    expect(out).toBe("Real prose survives.");
  });

  test("keeps heading depth", () => {
    expect(htmlToText("<h2>Pattern 1</h2><h3>Detail</h3>")).toBe("## Pattern 1\n\n### Detail");
  });

  test("list items become markdown bullets, without the tag padding", () => {
    const out = htmlToText("<ul><li> first </li><li>second</li></ul>");
    expect(out).toBe("- first\n- second");
  });

  test("pre blocks keep their shape and get fenced", () => {
    const out = htmlToText("<p>before</p><pre>line1\n  line2</pre><p>after</p>");
    expect(out).toContain("```\nline1\n  line2\n```");
  });

  test("collapses repeated nav-echo lines", () => {
    const out = htmlToText("<p>Navigation</p><p>Navigation</p><p>Body</p>");
    expect(out).toBe("Navigation\n\nBody");
  });

  test("tables keep cell separation", () => {
    const out = htmlToText("<table><tr><td>a</td><td>b</td></tr></table>");
    expect(out).toContain("a | b");
  });
});
