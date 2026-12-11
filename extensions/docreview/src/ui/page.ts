import { REVIEW_PAGE_SCRIPT } from "./client-script.js";

export type ReviewPageOptions = { basePath: string; initialDocumentId?: string };

const TOOL_WAVE_ONE = ["highlight", "underline", "strikethrough", "comment", "note", "text-box"];

/**
 * Server-rendered Control UI page for OpenReview: tool wave one, agent pre-annotation
 * triage per remark, and the speech toggle. The browser never touches the document store;
 * the page talks to the plugin endpoints this file is served next to.
 */
export function renderReviewPage(options: ReviewPageOptions): string {
  const tools = TOOL_WAVE_ONE.map(
    (tool) => '<button type="button" data-tool="' + tool + '">' + tool + "</button>",
  ).join("");
  const basePathJson = JSON.stringify(options.basePath).replace(/</gu, "\\u003c");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8"/>',
    '<meta name="viewport" content="width=device-width, initial-scale=1"/>',
    "<title>OpenReview</title>",
    "<style>",
    "  body { font-family: system-ui, sans-serif; margin: 0; display: grid; grid-template-columns: 260px 1fr; height: 100vh; }",
    "  aside { border-right: 1px solid #d0d0d0; padding: 12px; overflow: auto; }",
    "  main { padding: 12px; overflow: auto; }",
    "  ul { list-style: none; padding: 0; margin: 0; }",
    "  #documents li { padding: 6px 8px; cursor: pointer; border-radius: 6px; }",
    "  #documents li:hover { background: #f0f4ff; }",
    "  #doc { white-space: pre-wrap; border: 1px solid #d0d0d0; border-radius: 8px; padding: 12px; min-height: 220px; }",
    "  .badge { display: inline-block; padding: 1px 6px; border-radius: 10px; font-size: 11px; background: #e5e7eb; margin-right: 6px; }",
    "  .badge.agent { background: #dbeafe; }",
    "  .badge.human { background: #fef3c7; }",
    "  .annot { border: 1px solid #d0d0d0; border-radius: 8px; padding: 8px; margin-bottom: 8px; }",
    "  .annot.agent { border-left: 4px solid #2563eb; }",
    "  .actions button { margin-right: 6px; }",
    "  .bar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 8px 0; }",
    "</style>",
    "</head>",
    "<body>",
    "<aside>",
    "  <h2>OpenReview</h2>",
    "  <p>Tool wave one, per-remark triage, speech toggle.</p>",
    '  <p id="status">no review loaded</p>',
    '  <ul id="documents"></ul>',
    "</aside>",
    "<main>",
    '  <div class="bar">',
    '    <span>tool: <b id="tool-label">highlight</b></span>',
    '    <span id="tools">' + tools + "</span>",
    '    <label>speech <select id="speech"><option value="off">off</option><option value="dictation">dictation</option><option value="session">session</option></select></label>',
    '    <button type="button" id="writeback">write-back copy</button>',
    "</div>",
    '  <div class="bar">',
    '    <input id="remark" placeholder="remark (comment, note, text-box)"/>',
    '    <input id="replacement" placeholder="replacement text (tracked change)"/>',
    '    <button type="button" id="annotate">mark selection</button>',
    "</div>",
    '  <div id="doc"></div>',
    "  <h3>Remarks</h3>",
    '  <ul id="annotations"></ul>',
    "</main>",
    "<script>window.__OPENREVIEW_BASE__ = " + basePathJson + ";</script>",
    "<script>" + REVIEW_PAGE_SCRIPT + "</script>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
