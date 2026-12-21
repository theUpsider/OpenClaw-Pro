import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import type { PreviewNode, PreviewTag } from "./preview.js";

type MarkdownNode =
  | ReturnType<typeof fromMarkdown>
  | ReturnType<typeof fromMarkdown>["children"][number];

export function markdownPreview(source: string): PreviewNode[] {
  // Micromark consumes one leading BOM before counting UTF-16 offsets.
  // Keep parser comparisons relative, but expose ranges in the unmodified source.
  const bias = source.startsWith("\uFEFF") ? 1 : 0;
  const textTokens = new WeakMap<object, { start: number; end: number; valueEnd: number }[]>();
  const tree = fromMarkdown(source, {
    extensions: [gfmTable()],
    mdastExtensions: [
      gfmTableFromMarkdown(),
      {
        afterExit(token) {
          if (
            !["data", "characterReference", "characterEscape", "lineEnding"].includes(token.type)
          ) {
            return;
          }
          const parent = this.stack.at(-1);
          const node = parent && "children" in parent ? parent.children.at(-1) : undefined;
          if (node?.type !== "text" || node.position?.end.offset !== token.end.offset) {
            return;
          }
          const tokens = textTokens.get(node) ?? [];
          tokens.push({
            start: bias + token.start.offset,
            end: bias + token.end.offset,
            valueEnd: node.value.length,
          });
          textTokens.set(node, tokens);
        },
      },
    ],
  });

  function render(node: MarkdownNode, header = false): PreviewNode[] {
    const start = bias + (node.position?.start.offset ?? 0);
    const end = bias + (node.position?.end.offset ?? source.length - bias);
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
        return node.ordered ? [{ tag: "ol", listStart: node.start ?? 1, children }] : wrap("ul");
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
      case "html": {
        if (raw === node.value) {
          return [{ start, end }];
        }
        const tokens = textTokens.get(node);
        if (!tokens || tokens.at(-1)?.valueEnd !== node.value.length) {
          return [{ start, end, value: node.value }];
        }
        return tokens.map((token, index) => {
          const value = node.value.slice(tokens[index - 1]?.valueEnd ?? 0, token.valueEnd);
          return source.slice(token.start, token.end) === value
            ? { start: token.start, end: token.end }
            : { start: token.start, end: token.end, value };
        });
      }
      default:
        return children.length ? children : [{ start, end }];
    }
  }
  return render(tree);
}
