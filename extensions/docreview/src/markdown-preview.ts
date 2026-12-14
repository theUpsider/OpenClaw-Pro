import MarkdownIt from "markdown-it";

/**
 * Renders document text as an inert HTML preview for the OpenReview panel.
 *
 * Same safe options as the Control UI transcript renderer
 * (`src/gateway/control-ui-public-session-render.ts`): raw HTML is escaped instead
 * of executed, nothing is linkified, and soft line breaks become `<br>`.
 */
const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true });

/**
 * Only these schemes become links. `javascript:`, `data:`, unknown schemes and
 * relative targets stay plain text, so the preview never hands the browser a
 * target the document chose itself.
 */
function previewLinkAllowed(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

markdown.validateLink = (value) => previewLinkAllowed(value);

// Images must not fetch anything: show them as a link with their alt text (or as
// plain text when the target is not an allowed scheme), never as an <img>.
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index]!;
  const src = String(token.attrGet("src") ?? "");
  const alt = renderer.renderInlineAsText(token.children ?? [], options, env);
  const label = markdown.utils.escapeHtml(alt || src);
  if (!previewLinkAllowed(src)) {
    return label;
  }
  const title = token.attrGet("title");
  const titleAttr = title === null ? "" : ` title="${markdown.utils.escapeHtml(String(title))}"`;
  return `<a href="${markdown.utils.escapeHtml(src)}" rel="noreferrer noopener nofollow"${titleAttr}>${label}</a>`;
};

markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index]?.attrSet("rel", "noreferrer noopener nofollow");
  return renderer.renderToken(tokens, index, options);
};

/** The rendered preview for one document text; safe to place into the panel container. */
export function renderMarkdownPreview(source: string): string {
  return markdown.render(source);
}
