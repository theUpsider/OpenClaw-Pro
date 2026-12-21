import type JSZip from "jszip";
import { SaxesParser } from "saxes";
import { visibleDocxXml } from "./docx.js";
import type { PreviewNode, PreviewTag } from "./preview.js";

type Element = {
  name: string;
  attrs: Record<string, string>;
  children: Element[];
  text: string;
};

function parse(xml: string): Element {
  const root: Element = { name: "", attrs: {}, children: [], text: "" };
  const stack = [root];
  const parser = new SaxesParser();
  parser.on("doctype", () => {
    throw new Error("Unsupported Word doctype");
  });
  parser.on("opentag", ({ name, attributes }) => {
    if (stack.length > 128) {
      throw new Error("Word markup too deeply nested");
    }
    const node: Element = { name, attrs: attributes, children: [], text: "" };
    stack.at(-1)!.children.push(node);
    stack.push(node);
  });
  parser.on("text", (content) => {
    stack.at(-1)!.text += content;
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.write(xml).close();
  return root.children[0]!;
}

function child(node: Element | undefined, name: string) {
  return node?.children.find((item) => item.name === name);
}

function value(node: Element | undefined, name: string) {
  return child(node, name)?.attrs["w:val"];
}

function enabled(node: Element | undefined, name: string) {
  return child(node, name) && !["false", "0", "off", "none"].includes(value(node, name) ?? "");
}

function numbering(xml: string) {
  const root = parse(xml);
  type ListStyle = { tag: "ol" | "ul"; listStart?: number };
  const levels = new Map<string, Map<string, ListStyle>>();
  const numbers = new Map<string, string>();
  for (const node of root.children) {
    if (node.name === "w:abstractNum") {
      const kinds = new Map<string, ListStyle>();
      for (const level of node.children.filter((item) => item.name === "w:lvl")) {
        const start = Number(value(level, "w:start"));
        kinds.set(
          level.attrs["w:ilvl"] ?? "0",
          value(level, "w:numFmt") === "bullet"
            ? { tag: "ul" }
            : { tag: "ol", listStart: Number.isInteger(start) ? start : 1 },
        );
      }
      levels.set(node.attrs["w:abstractNumId"]!, kinds);
    } else if (node.name === "w:num") {
      numbers.set(node.attrs["w:numId"]!, value(node, "w:abstractNumId") ?? "");
    }
  }
  return (id: string, level: string): ListStyle =>
    levels.get(numbers.get(id) ?? "")?.get(level) ?? { tag: "ul" };
}

async function pictures(zip: JSZip, body: Element) {
  const images = new Map<string, string>();
  const rels = await zip.file("word/_rels/document.xml.rels")?.async("string");
  if (!rels) {
    return images;
  }
  const ids = new Set<string>();
  function visit(node: Element) {
    if (node.name === "a:blip" && node.attrs["r:embed"]) {
      ids.add(node.attrs["r:embed"]);
    }
    node.children.forEach(visit);
  }
  visit(body);
  let remaining = 4 * 1024 * 1024;
  for (const { attrs } of parse(rels).children) {
    const { Id, Target, Type, TargetMode } = attrs;
    if (!Id || !ids.has(Id) || !Type?.endsWith("/image") || TargetMode === "External" || !Target) {
      continue;
    }
    const match = /^(?:\/word\/)?media\/[^/\\]+\.(png|jpe?g|gif|webp)$/iu.exec(Target);
    if (!match) {
      continue;
    }
    const entry = zip.file(Target.startsWith("/") ? Target.slice(1) : "word/" + Target);
    if (!entry) {
      continue;
    }
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const stream = entry.nodeStream();
      stream
        .on("data", (chunk: Buffer) => {
          remaining -= chunk.length;
          if (remaining < 0) {
            stream.pause();
            resolve();
          } else {
            chunks.push(chunk);
          }
        })
        .on("end", resolve)
        .on("error", reject)
        .resume();
    });
    if (remaining < 0) {
      return images;
    }
    const mime = match[1]!.toLowerCase().replace(/^jpg$/u, "jpeg");
    images.set(Id, "data:image/" + mime + ";base64," + Buffer.concat(chunks).toString("base64"));
  }
  return images;
}

export async function docxPreview(zip: JSZip, xml: string, text: string): Promise<PreviewNode[]> {
  const body = child(parse(visibleDocxXml(xml)), "w:body");
  if (!body) {
    throw new Error("No Word body");
  }
  const kind = numbering(
    (await zip.file("word/numbering.xml")?.async("string")) ?? "<w:numbering/>",
  );
  const images = await pictures(zip, body);
  let imageBudget = 6 * 1024 * 1024;
  let offset = 0;
  function consume(content: string): PreviewNode {
    const start = offset;
    if (!text.startsWith(content, offset)) {
      throw new Error("Word preview text mismatch");
    }
    offset += content.length;
    return { start, end: offset };
  }

  function render(node: Element, inParagraph = false): PreviewNode[] {
    const wrap = (tag: PreviewTag, children: PreviewNode[]): PreviewNode[] => [{ tag, children }];
    const children = () =>
      node.children.flatMap((item) => render(item, inParagraph || node.name === "w:p"));
    switch (node.name) {
      case "w:pPr":
      case "w:rPr":
      case "w:tblPr":
      case "w:tcPr":
        return [];
      case "w:tbl":
        return wrap("table", children());
      case "w:tr":
        return wrap("tr", children());
      case "w:p": {
        if (inParagraph) {
          return wrap("span", children());
        }
        const props = child(node, "w:pPr");
        const style = value(props, "w:pStyle") ?? "";
        const heading = /^(?:Heading|Überschrift)\s*([1-6])$/iu.exec(style);
        const headings = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
        const tag = heading
          ? (headings[Number(heading[1]) - 1] ?? "p")
          : style === "Title"
            ? "h1"
            : "p";
        const content = children();
        consume("\n");
        const result = wrap(tag, content);
        if (enabled(props, "w:pageBreakBefore")) {
          result.unshift({ tag: "page-break" });
        }
        return result;
      }
      case "w:r": {
        const props = child(node, "w:rPr");
        let content = children();
        for (const [property, tag] of [
          ["w:b", "strong"],
          ["w:i", "em"],
          ["w:u", "u"],
          ["w:strike", "s"],
        ] as const) {
          if (enabled(props, property)) {
            content = wrap(tag, content);
          }
        }
        return content;
      }
      case "w:t":
        return [consume(node.text)];
      case "w:br":
      case "w:cr":
        return node.attrs["w:type"] === "page" ? [{ tag: "page-break" }] : wrap("br", []);
      case "w:tab":
        return wrap("span", []);
      case "a:blip": {
        const src = images.get(node.attrs["r:embed"] ?? "");
        if (!src || src.length > imageBudget) {
          return [];
        }
        imageBudget -= src.length;
        return [{ tag: "img", src, alt: "Embedded picture" }];
      }
      default: {
        const result: PreviewNode[] = [];
        let list: PreviewNode[] | undefined;
        let key = "";
        for (const item of node.children) {
          const props = !inParagraph && item.name === "w:p" ? child(item, "w:pPr") : undefined;
          const num = child(props, "w:numPr");
          const id = value(num, "w:numId");
          const style = value(props, "w:pStyle") ?? "";
          if (id ? id !== "0" : /^List(?:Bullet|Number)/iu.test(style)) {
            const level = value(num, "w:ilvl") ?? "0";
            const next = (id ?? style) + ":" + level;
            if (!list || key !== next) {
              key = next;
              list = [];
              result.push(
                id
                  ? { ...kind(id, level), children: list }
                  : { tag: /^ListNumber/iu.test(style) ? "ol" : "ul", children: list },
              );
            }
            list.push({ tag: "li", children: render(item) });
          } else {
            list = undefined;
            result.push(...render(item, inParagraph));
          }
        }
        return node.name === "w:tc" ? wrap("td", result) : result;
      }
    }
  }
  const preview = render(body);
  if (offset !== text.length) {
    throw new Error("Incomplete Word preview");
  }
  return preview;
}
