import { describe, expect, it } from "vitest";
import { renderMarkdownPreview } from "./markdown-preview.js";

describe("renderMarkdownPreview", () => {
  it("escapes raw HTML instead of executing it", () => {
    const html = renderMarkdownPreview('<script>alert("x")</script>\n\n<b>bold</b>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });

  it("keeps javascript:, data:, unknown schemes and relative targets as text", () => {
    for (const href of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<b>x</b>",
      "ftp://example.com",
      "./other.md",
    ]) {
      const html = renderMarkdownPreview(`[click](${href})`);
      expect(html, href).not.toContain("<a");
      expect(html, href).toContain("click");
    }
  });

  it("links only http, https and mailto targets", () => {
    expect(renderMarkdownPreview("[site](https://example.com/a?b=1)")).toContain(
      '<a href="https://example.com/a?b=1" rel="noreferrer noopener nofollow">site</a>',
    );
    expect(renderMarkdownPreview("[site](http://example.com)")).toContain(
      '<a href="http://example.com" rel="noreferrer noopener nofollow">site</a>',
    );
    expect(renderMarkdownPreview("[mail](mailto:review@example.com)")).toContain(
      '<a href="mailto:review@example.com" rel="noreferrer noopener nofollow">mail</a>',
    );
  });

  it("shows images as links with their alt text and never as <img>", () => {
    const html = renderMarkdownPreview('![Ein Plan](https://example.com/plan.png "Titel")');
    expect(html).not.toContain("<img");
    expect(html).toContain(
      '<a href="https://example.com/plan.png" rel="noreferrer noopener nofollow" title="Titel">Ein Plan</a>',
    );
  });

  it("renders headings, lists, code blocks and tables", () => {
    const html = renderMarkdownPreview(
      "# Vertrag\n\n- Punkt eins\n\n```ts\nconst x = 1;\n```\n\n| Feld | Wert |\n| --- | --- |\n| Frist | Dezember |",
    );
    expect(html).toContain("<h1>Vertrag</h1>");
    expect(html).toContain("<li>Punkt eins</li>");
    expect(html).toContain('<code class="language-ts">const x = 1;\n</code>');
    expect(html).toContain("<th>Feld</th>");
    expect(html).toContain("<td>Dezember</td>");
  });

  it("keeps single line breaks inside a paragraph", () => {
    expect(renderMarkdownPreview("Zeile eins\nZeile zwei")).toContain(
      "<p>Zeile eins<br>\nZeile zwei</p>",
    );
  });
});
