import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import type { PreviewNode, PreviewTag } from "./preview.js";

type MarkdownNode =
  | ReturnType<typeof fromMarkdown>
  | ReturnType<typeof fromMarkdown>["children"][number];

export function markdownPreview(source: string): PreviewNode[] {
  const tree = fromMarkdown(source, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  });

  function render(node: MarkdownNode, header = false): PreviewNode[] {
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? source.length;
    const raw = source.slice(start, end);
    const children =
      "children" in node
        ? node.children.flatMap((child, index) =>
            render(child, node.type === "table" ? index === 0 : header),
          )
        : [];
    const wrap = (tag: PreviewTag, content = children): PreviewNode[] => [
      { tag, children: content },
    ];
    switch (node.type) {
      case "root":
        return children;
      case "heading":
        return wrap(`h${node.depth}`);
      case "paragraph":
        return wrap("p");
      case "strong":
        return wrap("strong");
      case "emphasis":
        return wrap("em");
      case "blockquote":
        return wrap("blockquote");
      case "list":
        return wrap(node.ordered ? "ol" : "ul");
      case "listItem":
        return wrap("li");
      case "table":
        return wrap("table");
      case "tableRow":
        return wrap("tr");
      case "tableCell":
        return wrap(header ? "th" : "td");
      case "thematicBreak":
        return wrap("hr");
      case "break":
        return wrap("br");
      case "definition":
        return [];
      case "image":
      case "imageReference": {
        const value = node.alt || "Image";
        return [
          node.alt && raw.startsWith(node.alt, 2)
            ? { start: start + 2, end: start + 2 + node.alt.length }
            : { start, end, value },
        ];
      }
      case "link": {
        if (
          URL.canParse(node.url) &&
          ["https:", "http:", "mailto:"].includes(new URL(node.url).protocol)
        ) {
          return [{ tag: "a", href: node.url, children }];
        }
        return children;
      }
      case "linkReference":
        return children;
      case "inlineCode":
      case "code": {
        const opening =
          node.type === "inlineCode"
            ? /^`+/u.exec(raw)?.[0]
            : /^(?:`{3,}|~{3,}).*?\r?\n/u.exec(raw)?.[0];
        const from = opening?.length ?? 0;
        const offset = raw.indexOf(node.value, from);
        const code = wrap(
          "code",
          offset >= 0
            ? [{ start: start + offset, end: start + offset + node.value.length }]
            : [{ start: start + from, end, value: node.value }],
        );
        return node.type === "code" ? wrap("pre", code) : code;
      }
      case "text":
      case "html":
        if (raw !== node.value) {
          let prefix = 0;
          while (prefix < node.value.length && raw[prefix] === node.value[prefix]) {
            prefix++;
          }
          if (raw[prefix - 1] === "&") {
            prefix--;
          }
          let suffix = 0;
          while (
            suffix < Math.min(raw.length, node.value.length) - prefix &&
            raw.at(-1 - suffix) === node.value.at(-1 - suffix)
          ) {
            suffix++;
          }
          const pieces: PreviewNode[] = [];
          if (prefix) {
            pieces.push({ start, end: start + prefix });
          }
          const value = node.value.slice(prefix, node.value.length - suffix);
          if (value) {
            pieces.push({ start: start + prefix, end: end - suffix, value });
          }
          if (suffix) {
            pieces.push({ start: end - suffix, end });
          }
          return pieces;
        }
        return [{ start, end }];
      default:
        return children.length ? children : [{ start, end }];
    }
  }
  return render(tree);
}
