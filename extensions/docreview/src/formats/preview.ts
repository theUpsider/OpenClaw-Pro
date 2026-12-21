export type PreviewTag =
  | "p"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "h5"
  | "h6"
  | "strong"
  | "em"
  | "s"
  | "u"
  | "blockquote"
  | "code"
  | "pre"
  | "ol"
  | "ul"
  | "li"
  | "table"
  | "tr"
  | "td"
  | "th"
  | "hr"
  | "br"
  | "span";

export type PreviewNode =
  | { start: number; end: number; value?: string }
  | { tag: PreviewTag; children: PreviewNode[]; listStart?: number }
  | { tag: "a"; href: string; children: PreviewNode[] }
  | { tag: "img"; src: string; alt: string }
  | { tag: "page-break" };
