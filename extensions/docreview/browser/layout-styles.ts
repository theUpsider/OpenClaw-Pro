export const layoutStyles = `
[data-resize], .bottom-bar { display:none; }
#review-bottom { display:contents; }
@container (width > 760px) {
  .app-shell {
    grid-template-columns: min(var(--review-docs,260px),30%) 10px minmax(0,1fr) 10px min(var(--review-remarks,340px),32%);
    grid-template-areas: "docs docs-edge editor remarks-edge remarks";
  }
  .pane-docs, .pane-remarks { border:0; }
  [data-resize] {
    display:flex;
    align-items:center;
    justify-content:center;
    cursor:col-resize;
    touch-action:none;
    user-select:none;
    background:linear-gradient(to right,transparent 45%,var(--border) 45% 55%, transparent 55%);
  }
  [data-resize]::before { content:""; width:4px; height:40px; border-radius:4px; background:var(--muted); }
  [data-resize]:is(:focus-visible,:hover,:active)::before { background:var(--accent); }
  [data-resize="docs"] { grid-area:docs-edge; }
  [data-resize="remarks"] { grid-area:remarks-edge; }
  [data-resize="stack"] { display:none; grid-area:stack-edge; }
  [data-resize][aria-orientation="horizontal"] {
    flex:1;
    cursor:row-resize;
    background:linear-gradient(transparent calc(50% - .5px),var(--border) calc(50% - .5px) calc(50% + .5px),transparent calc(50% + .5px));
  }
  [data-resize][aria-orientation="horizontal"]::before { width:40px; height:4px; }
  .bottom-bar { display:flex; justify-content:flex-end; gap:var(--space-2); }
  #toggle-bottom { font-size:var(--text-xs); }
  #review-bottom { display:flex; flex-direction:column; flex:none; height:var(--review-bottom,auto); max-height:max(180px,50%); overflow:auto; }
  #review-bottom .composer { border:0; flex:1; }
  .composer-fields, .composer-fields textarea { flex:1; }
  .bottom-collapsed :is(#review-bottom,[data-resize="bottom"]) { display:none; }
}
@container (760px < width <= 1180px) {
  .app-shell {
    grid-template-columns:min(var(--review-docs,240px),30%) 10px minmax(0,1fr);
    grid-template-rows:minmax(0,1fr) 12px min(var(--review-stack,35%),48%);
    grid-template-areas:"docs docs-edge editor" "docs docs-edge stack-edge" "docs docs-edge remarks";
  }
  [data-resize="remarks"] { display:none; }
  [data-resize="stack"] { display:flex; }
}
`;
