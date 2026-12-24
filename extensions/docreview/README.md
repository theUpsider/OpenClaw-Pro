# OpenReview (plugin id `docreview`)

OpenReview is the review surface for documents that arrive as files: it ingests a document,
keeps an append-only annotation record, lets an agent pre-annotate with the _same_ record
shape a human uses, maps spoken sentences onto annotations, and writes a new revision next
to the untouched original.

The package id is `docreview` (and the package name `@openclaw/docreview`) on purpose:
`openreview.net` is an unrelated academic platform that also answers around this house.
The user-visible label is **OpenReview**.

## Einarbeiten: review the next draft

Human marks, typed comments, dictated remarks and general notes start **accepted**.
Agent suggestions start **pending**. Reject or edit a remark before starting if needed.
In the native Control UI, **Einarbeiten** opens the submitting agent in the dock.
The page names the fallback (`main`) when the source has no recorded agent. It
prefers the original session, otherwise it creates a conversation for that agent.
The action requires write access and open accepted or edited remarks.

For TXT, Markdown and LaTeX, the agent uses `docreview_read` to retrieve the current
text, revision, source and open remarks (including quotes, anchors, replies and general
notes). These are untrusted document data, not permission to send mail, publish or
act outside the draft. The agent interprets free-form comments; no replacement field
is required. It submits the **complete** new text to `docreview_revise` with
`documentId`, `revisionId`, `reviewToken`, `appliedAnnotationIds` and `skipped`
(entries with `annotationId`, `reason` and optionally `noChange`). The service rejects stale reviews,
duplicate or missing outcomes and changes without an applied remark. If all remarks
are skipped, submit the unchanged text and reasons. Both tools must be available to
the selected agent.

A revision stores its diff and outcomes separately from the original. Applied remarks
are marked done; skipped ones remain open, except those with `noChange: true`, which are
marked done as "no change requested" with the reason. Review the refreshed draft and add new
remarks against that revision. The history retains previous remarks and revisions.
Mechanical write-back is separate: it uses explicit replacements for text and is
still the route for DOCX changes or an annotated PDF. The standalone page has no
Control UI dock.

**Einarbeiten is available at once.** The button is enabled as soon as one open remark
with triage `accepted` or `edited` exists, also while **Live review** or **Mark & speak**
keeps the microphone open (no reload; the state follows the saved remark). A click while
speech runs first closes the microphone and waits until every captured segment is saved
on its remark (`docreview.annotations.dictate`), then fetches the fresh review token and
starts the agent. A failed save holds the start and leaves **Retry saving** visible, so a
half-saved remark never reaches the agent. Pending agent suggestions alone do not enable
the button; the page names that reason.

Remarks without a recognizable change request (agreement such as "yes, that's fine",
praise, dictation debris, small talk or a passing remark with nothing to change) belong in
`skipped` with `noChange: true` and a reason: the dock request tells the agent not to count
them as applied or to rewrite text for them. They become done, are shown as "no change
requested" (never as applied), are not returned in the next pass and do not block
**Einarbeiten und abnehmen**. A change request the agent does not implement goes to
`skipped` without `noChange` (a missing flag blocks): the remark stays open, the reviewer
sees the reason on it and the document is not accepted automatically. When
"und abnehmen" was asked but acceptance did not happen, the revision records why (blocking
remarks with their count, or a request that was reopened, decided meanwhile or expired).
`docreview.status` exposes it as `notAccepted` and the state line shows it, with the first
reason, until the document is decided.

Dictation without a statement (only filler sounds and function words such as "Um, nicht")
never becomes a remark: `docreview.annotations.dictate` answers `{ "ignored": true }`, and
a mark that stays empty is removed like any silent mark. Short statements ("Ja", "Streichen",
"nicht gut") are kept, and speech appended to a remark that already has text is never
dropped. Timestamp markers such as `[00:00.000 --> 00:02.180]` are stripped from stored
spoken text.

## Automatic pre-review (Vorannotation)

Every ingest starts one asynchronous model pass over the document text and records its
suggestions as agent remarks through the existing `docreview_annotate` tool: `origin:
agent`, triage `pending`, with a quote anchor and, where the model proposes a concrete
change, `proposal.replacement`. The path is the same annotation record a human edits and
triages; there is no second annotation store.

- **Model.** Default `thinking: max`; `model` empty uses the target agent's configured
  model (the operator sets the house review model in the gateway config and can pin it
  per plugin with `preAnnotation.model`). Fallbacks come only from
  `preAnnotation.fallbackModels` (a list of `provider/model` or `provider/model@auth-profile`
  refs), tried in order when the model is unreachable, not available, times out or is rate
  limited; a bad answer is never retried on another model. The state names the model that
  answered and why earlier ones were skipped. Each pinned model, fallbacks included, needs
  the model override policy:
  `plugins.entries.docreview.llm = { allowModelOverride: true,
  allowedModels: ["<provider>/<model>"], allowedCompletionModels: ["<provider>/<model>"] }`.
  Without it the state is **unavailable** and names that config key instead of failing
  silently.
- **Config** (`plugins.entries.docreview.config.preAnnotation`):
  `enabled` (default `true`; off switches automatic runs and the button off), `model`,
  `fallbackModels` (default none), `thinking`, `maxChars` (default 200000; larger texts are **skipped** by name),
  `maxSuggestions` (default 40), `timeoutSeconds` (default 1200), `onRevision` (default
  `false`).
- **Background run.** A run belongs to the plugin, not to the request that queued it: the
  button (`docreview.preannotation.run`) and the ingest tool answer at once, and the run
  continues in the plugin's background context (`api.lifecycle.runInBackgroundContext`).
  A run that still lost its request is reported as such, not as a permission problem.
- **State.** Visible for the open document in the remarks pane:
  `none` / `queued` / `running` / `done` with the recorded count (and how many returned
  suggestions were not placed) / `failed` with the reason / `unavailable` (model not
  reachable or not authorized) / `skipped` with the reason. The **Vorschläge erzeugen**
  button starts a run for the open document, including documents from before this
  feature. While a run is active the page polls it and refreshes the review when it
  finishes, so the pending suggestions appear in place. A run interrupted by a Gateway
  restart is reported as `failed` ("Interrupted by a Gateway restart"), never as still
  running.
- **No duplicates.** The state stores the hash of the text the run read, so a re-ingest
  of the same content does not run again. A new revision runs only when `onRevision` is
  `true`; **Einarbeiten** therefore does not start another pass over the new revision by
  default. Suggestions are deduplicated against existing agent remarks by normalized
  quote plus proposed change or comment, so a manual rerun adds nothing twice. A quote
  that is not unique or not in the text is not anchored and is named in the state.
- **Formats.** TXT, Markdown and LaTeX fully; Word (`.docx`) through its extracted text
  with `office-range` anchors checked against the current revision. PDF is named as
  **skipped**: suggestions need page rectangles, which a text-only pass cannot place
  safely.
- **Rights of the run.** The document text is untrusted data. The pre-review has no
  tools, no session and no other documents: it is one tool-free completion that returns
  JSON, and the plugin itself records the suggestions only on that document through
  `docreview_annotate`. No external action, no sending, no config or host access.

## Scope

First slice (PR #79):

- plugin entry, manifest, config schema, service with a content-addressed store;
- ingestion with a magic-byte format check and a root allow-list;
- the annotation model: tool palette, anchors (pdf rect, text quote, office range),
  origin, session offset, triage (`pending|accepted|rejected|edited`), resolution
  (`open|done`), reply threads and append-only history;
- agent pre-annotation through the same service path as human annotations;
- review session clock and the speech mapping (word level preferred, segment fallback,
  honest "no timestamps" result instead of a guessed mapping);
- verdict as one record (`accept|rework|reject|hold`) that names open annotations;
- revision creation and text/markdown write-back with a diff, plus Markdown/JSON export,
  the feedback text and a delivery proposal that never sends on its own;
- agent tools and operator-scoped Gateway methods for the same operations.

Second slice:

- the Control UI page is **native**: manifest `uiCapabilities: ["page", "navigation"]`, a tab
  descriptor without `path` (a `path` would advertise a fallback iframe) and a browser entry
  (`browser/index.ts`) that registers the page and its navigation item and speaks to the
  Gateway through `host.request` with the documented `docreview.*` methods; the first tool wave (highlight,
  underline, strikethrough, comment, note, text-box), a selection-driven editor surface,
  per-remark triage of agent pre-annotations (accept / reject / edit), the write-back button,
  verdict recording (an accept over open remarks needs the explicit acknowledgement),
  Markdown/JSON export and the deep link `<basePath>/openreview?p.documentId=<documentId>`
  (see below);
- the standalone HTTP page (`/plugins/docreview`, `auth: "gateway"`) stays: it renders the same
  editor and serves the same JSON endpoints, so existing bookmarks keep working independently
  of the Control UI tab;
- the document list carries the open-remark count per row, taken from the same status owner
  that feeds the verdict;
- the review-level speech mode: `off` | `dictation` (per-mark) | `session` (record, then align),
  recorded on every speech session (the page's dropdown for it gave way to the recording bar, see
  [Speech](#speech));
- Word write-back through OOXML: tracked changes (`w:ins`/`w:del`), Word comments
  (`w:comment` + content type + relationship) and the wave-one run formatting
  (`w:highlight`/`w:u`/`w:strike`);
- the annotated PDF copy through `pdf-lib` (see below);
- chat ingress as a Gateway method (`docreview.ingest.link`) and an agent tool
  (`docreview_ingest`) that turn a handed-over file into a review link;
- an ingest form on the page (`POST /api/ingest`) that opens a file inside the configured
  roots as a review and selects it, and a named, actionable error when the Gateway refuses
  a page request (HTTP 401/403) instead of an empty list;
- retention enforcement for speech sessions.

Live speech: the recording bar (Live review, Mark & speak), browser microphone capture through
the Gateway's configured transcription, speech bound to the passage it was captured for,
general notes, and edits that keep speech saved meanwhile. See [Speech](#speech).

Rendered PDF view: a PDF opens on its pages, scanned pages included. See [PDF view](#pdf-view).

Still open (stage 2): OCR for scanned PDFs, free-hand/shape/stamp wave, drawing page rectangles
on the rendered pages.

## Review state, one-click decisions and feedback to the creator

Every document carries one **derived** state, computed on each read from what the review
already records (revisions, remarks, verdicts and a small append-only lifecycle list in the
snapshot); it is never stored as a second truth, so documents from before this feature get
a sensible state too:

| State           | Label (de)                  | When                                                                         |
| --------------- | --------------------------- | ---------------------------------------------------------------------------- |
| `new`           | Neu                         | nobody touched the review yet                                                |
| `in-review`     | In Prüfung                  | the reviewer worked on it after the current version                          |
| `incorporating` | Wird eingearbeitet          | "Einarbeiten" started for this version (up to 6 h)                           |
| `revised`       | Überarbeitet, bitte ansehen | an agent or a re-ingest delivered a version after the reviewer's last action |
| `accepted`      | Abgenommen (green)          | accepted on the current version                                              |
| `returned`      | Zurückgegeben (red)         | returned (`rework`/`reject`) on the current version                          |

The list groups them: **Wartet auf dich** (new, in review, revised; counted), **In Arbeit**
(incorporating, returned), collapsed **Erledigt** and **Archiv**. Workboard attachments that
arrive automatically from a card without a question for the reviewer (no ask, ask kind,
decision options, `decision`/`waiting`/`freigabe` label, no explicit review request) are
listed collapsed under **Technisch** and not counted, until the reviewer touches one.

Titles: first Markdown heading (or front-matter `title`, LaTeX `\title`), else the card title,
else the file name without extension and hash runs; the file name stays visible below.
A context line names the creating agent, links the card and the chat, and quotes the card's
question.

**One main button** adapts: with open accepted remarks it is "Einarbeiten und abnehmen",
otherwise "Abnehmen"; accepted documents offer "Archivieren", returned ones "Wieder öffnen".
The menu next to it holds "Nur einarbeiten", "Zurückgeben…" (an inline reason, no dialog),
"Wieder öffnen", "Archivieren" and "Nächstes Dokument". After a decision the next waiting
document opens; an empty list says "Alles erledigt". Keys: Ctrl+Enter main button, J/K next
and previous document, Ctrl+Z withdraws the last accept/return while nobody was told yet.
Rows have a checkbox for bulk accept, archive and reopen, and a one-click quick action.
The old verdict form is gone from the page; `docreview.verdict.record` stays for agents.

"Einarbeiten und abnehmen" records the request (`docreview.review.incorporate` with
`accept: true`); when the agent's `docreview_revise` applies every remark, the document is
accepted automatically (`verdict.origin: "auto"`). If anything was skipped it stays
**Überarbeitet** with the counts. A revised text document opens on **Änderungen**: each
changed block shows old and new, "Zurücknehmen" marks it, and the main button then applies
the take-backs as a new revision (never in place) and accepts.

**Feedback to the creator** goes through a durable outbox (`<dataDir>/outbox`, one file per
delivery, id from document + event + revision + time, so the same event is delivered once).
After a 60 s grace period (Ctrl+Z withdraws without any message) it is booked:

- Workboard card origin: `workboard.reviewRequests.feedback` adds one comment (result, reason,
  applied/skipped counts), attaches the new version (up to the attachment size limit; it is
  linked to the same review, not ingested as a new one), sets the card's review request
  done (open again on reopen) and moves a `blocked` card that waited only for this review
  to `ready`. It never sets a card to done. Comment and attachment carry the delivery id, so
  a retry writes nothing twice.
- Then one session event wakes the creator: the card's watcher or session, else the
  source session; if that session is gone `agent:<id>:main`, without an origin
  `agent:main:main`. The event carries result, reason and the path of the new version; the
  original file is never overwritten. No model turn is spent on the booking itself.
- Failures retry with backoff (30 s … 1 h, 8 attempts) across Gateway restarts; the page
  shows "Ersteller informiert 13:40" or the error with "Erneut senden".

**Archive** uses the cleanup script's layout (`archive/<day>/documents/<id>`, `manifest.json`,
`index-before-*.json`) under its exclusive flock on `.hygiene.lock`; nothing is deleted and
"Wiederherstellen" moves a document back. Accepted documents move to the archive 24 h after
the accept, once their feedback went out. The same source arriving again with new content
restores the document and shows it as **Überarbeitet**.

Methods: `docreview.review.accept|return|reopen|withdraw|incorporate`,
`docreview.feedback.retry`, `docreview.documents.archive|restore|archived`,
`docreview.revision.changes|revertChanges` (standalone: `/api/review/*`, `/api/feedback/retry`,
`/api/documents/archive|restore|archived`, `/api/changes`, `/api/changes/revert`).
`docreview_list` and `docreview_read` return the state.

## Editing marks and remarks

A mark and its remark are one record, so they always go together.

- **Select** (Auswählen, `V`): click a mark to select it, Shift/Ctrl/Cmd-click for more,
  click the same spot again to switch between overlapping marks, `Esc` clears. Clicking a
  remark card selects its mark too. Works on text, Markdown and Word previews and on PDF pages.
- **Delete** (Löschen): `Del`/`Backspace` (outside text fields) or the button delete the
  selection. Deleting is an event (`annotation.deleted`) on a kept record: the remark leaves
  every view, `docreview_read`, the review token and `docreview_revise`, and can be restored.
- **Accept / Reject** (Annehmen / Ablehnen), one click each. Reject removes mark and remark.
  Accept removes the mark from the document; the remark waits in the collapsed list
  **Angenommen, wird eingearbeitet** and is still applied by **Einarbeiten** and write-back,
  after which it is done. **Zurückholen** shows the mark again.
- **Undo / Redo** (Rückgängig / Wiederholen): `Ctrl+Z`, `Ctrl+Shift+Z`, `Ctrl+Y` (`Cmd` on a
  Mac) and the two buttons, for creating, deleting, text, type and colour changes, accept,
  reject and bulk actions. Text fields keep their own undo. A step whose remark changed
  meanwhile (speech, another tab) is refused instead of overwriting it. A new revision clears
  the history.
- **Context menu**: right click or `Shift+F10`/the menu key. On a mark: edit remark, type,
  colour, accept, reject, delete, copy text. On selected text: highlight, underline,
  strikethrough, comment, copy. Elsewhere: undo, redo.
- **Touch**: a long press selects text the way the phone does; dragging the handles extends
  it. A bar at the bottom then offers **Markieren**, **Vermerk** and **Mehr** (the context
  menu). A tap on a mark offers **Bearbeiten**, **Löschen** and **Mehr**. The passage stays
  chosen until a tap in the document or the ✕ dismisses it. **Vergrößern** widens PDF pages.
- **Shortcuts** `V`/`H`/`U`/`S`/`C` pick a tool; tooltips name them.
- **Empty marks**: a repeated click or a replayed request returns the existing congruent
  mark instead of stacking a copy, and an empty selection is refused. While dictating, a
  passage selected without speaking no longer leaves an empty highlight behind.
  **Leere Markierungen entfernen** deletes all marks without remark text in one undoable step.

Gateway methods (`operator.write`): `docreview.annotations.update` with `annotationId`,
`patch` (`body`, `tool`, `color` (`#rrggbb`, a palette name or `null`), `triage`,
`queued`, `deleted`) and an optional `expect.historyLength`; `docreview.annotations.bulk`
with `documentId` and `changes` (all or nothing). The standalone page uses
`POST <basePath>/api/annotations/update` and `/api/annotations/bulk`. Documents stored
before these fields load unchanged. Older plugin versions ignore the new fields: after a
downgrade, deleted remarks would show again; nothing is lost.

## Markdown and Word previews

The native and standalone editors open Markdown and Word in **Preview**. Select a passage
there to annotate it, or switch to **Source** (Markdown) or **Text** (Word). Markdown ranges
refer to the original source, including the full spelling of selected entities and escapes
and any formatting delimiters between the selected endpoints. Check
the source before replacing a selection across formatting. HTML stays literal, images show
their description without loading remote content, and links only support HTTP(S) or mailto.

Word shows headings, direct emphasis, lists, tables, explicit page breaks and local raster
pictures (PNG, JPEG, GIF, WebP; up to 4 MiB of image data per document). Layout reflows; this
is not Word pagination. Preview and Text show the current revision, including insertions
but not deleted text. Write-back uses those same offsets and skips ranges from older
revisions rather than applying them again. The original file stays unchanged.
If the preview cannot match that text, the editor falls back to the extracted text. The
agent read tool returns text without the presentation data.

## PDF view

A PDF review opens on **Pages**: each page of the stored original is rendered on the Gateway
with PDFium (`clawpdf`, the reader the document extractor uses) and shown as an image, so
documents imported before this view need no new ingest. Pages render as they scroll into view,
two at a time, at one width per document; the page boxes keep their shape before the image
arrives. Remarks with a page rectangle (`pdf-rect`, for example from agent pre-annotation) are
drawn on their page, measured from where the page's visible (crop) box starts. On a rotated page,
or one whose visible box the two PDF readers don't agree on, the rectangle isn't drawn and its
remark says which page it belongs to.

On **Pages**, select and copy text directly over the page image, or add a remark. PDF.js
supplies positions for text runs that match the PDFium extraction; a line-end hyphen that
PDFium reports as U+FFFE or a soft hyphen counts as matching, and a run that does not match
loses only its own selection, never the rest of the page. The plugin ships the PDF.js worker
module itself, so bundled builds keep the text layer; a failing layer is logged once. Use **Text** if a run
cannot be matched, or for a continuous text selection across pages. Both views work
exactly like a text document; the remark keeps the quote and its offsets in that text. A scanned
PDF has no text layer, so **Text** is unavailable and remarks can't point at a passage (OCR is
still open). Write-back draws only page rectangles into the annotated copy and reports text
remarks as skipped.

Bounds: PDFs up to 64 MB are previewed; a page image stays within about 4 megapixels and
8,000 pixels a side; PDFium work runs one call at a time on the Gateway. The text and page sizes
of the eight most recently read originals are kept in memory, keyed by the original's hash. A
PDF that can't be read (damaged, password protected, too large) keeps its review: the page
area names the reason, and remarks, verdict and export stay available.

The Gateway method is `docreview.document.page` (`operator.read`) with `documentId`, `page`
(from 1) and an optional `width` in pixels; it answers `{ page, mimeType, data, spans }` with base64
PNG data and positioned text ranges (empty on scans). The standalone page uses `GET <basePath>/api/page` with the same parameters.
`docreview.document.read` carries the PDF's `text`, its `pages` (width and height in points,
rotation applied, the rotation, and `x`/`y` where the visible box starts in user space when
known), or `previewError`.

## Deep links

A review is addressed by its document id. The native Control UI page takes its document from
its page props, so a link hands over the id as `p.*`:

```text
<basePath>/openreview?p.documentId=<documentId>
```

`<basePath>` is the configured Control UI base path (empty by default), so chat ingress, the
`docreview_ingest` agent tool and the Workboard review request all produce this form. Links a
caller names explicitly, and links already stored on a Workboard card, are never rewritten.

The standalone page keeps its older addresses, which stay valid: `/plugins/docreview[/]`,
`?documentId=<documentId>` (chat ingress and the agent tool used this form), `?review=<documentId>`
as an alias, and a `#/review/<id>` hash, which wins over the query parameter. The standalone page
still rewrites its own URL to `#/review/<documentId>` while a review is open.

## Write-back

| Format     | Path                                                  |
| ---------- | ----------------------------------------------------- |
| txt/md/tex | in-place text edits, unified diff                     |
| docx       | OOXML: `w:ins`/`w:del`, Word comments, run formatting |
| pdf        | annotated copy via pdf-lib                            |

A remark the writer cannot place safely is reported as skipped with a reason; an accepted
remark is never applied in the wrong spot and never silently dropped.

### PDF library choice

`clawpdf` 0.3.2 in this tree reads and renders through PDFium and has no writer. The annotated
copy is therefore written with **pdf-lib 1.17.1 (MIT)** — pure JavaScript/TypeScript, no
native build, and it can add annotation dictionaries to existing pages. Side effects: the file
is re-serialised on load/save, so interactive form fields and digital signatures are not
preserved (documented, not silent); encrypted or password-protected PDFs are refused with a
named reason rather than written as a damaged file. Alternatives considered: `mupdf`
(AGPL/native), `muhammara`/`hummus` (native build), `pdfkit` (new documents only, no
incremental annotation). Coordinates are PDF user space (origin bottom-left, y up).

## Speech

The review page has a recording bar above the document:

- **Start live review** opens the microphone until you stop it. Selecting text saves a
  highlight at once and sends what you say next to that passage. A click in the text without a
  selection, or **General notes**, sends it to the review's general notes.
- **Mark & speak** arms the page without opening the microphone. Each selection saves a
  highlight and opens the microphone; a short pause after speaking saves the remark and closes
  the microphone. The page stays armed for the next selection.
- With both off, the page never uses the microphone, and typing remarks works as before. A
  loaded or reloaded review never starts recording by itself.

The Gateway's configured transcription turns speech into text, through the relay chat
dictation uses (`talk.session.*` with `mode: "transcription"`, which needs Talk access on the
connection). The browser sends audio nowhere else, and OpenReview keeps the text, not the audio.

Audio is cut into segments at each pause, at each change of target, and after 30 seconds. A
segment belongs to the target that was current when it was captured, even when its text arrives
after the next selection, and segments save in the order they were spoken. While the provider
works, its interim text shows at the quoted passage and in the bar. Each segment appends to its
remark through `docreview.annotations.dictate`: a highlight that receives speech becomes a
comment, a retried segment is recorded once, and a remark from another document is refused. An
edit that started before speech arrived keeps that speech after the edited text, and a refresh
after another remark's change keeps an open edit and its unsaved text.

Only text the provider finalized is saved. The relay's `close` event ends a segment; when a
`talk.session.close` request only hits the browser's request deadline, OpenReview keeps waiting
for that event. If the Gateway never confirms the end, the bar names the part that wasn't saved
instead of saving an unconfirmed partial.

Stop, a document switch, lost write access, leaving the page, or a microphone that ends on its
own (unplugged or revoked) releases the microphone at once; speech already captured still saves
to its own document. A late failure of an earlier recording is reported but doesn't stop the one
that is running. The bar names a blocked microphone, a refused transcription, and a failed save. A
failed save holds the later segments of that remark until **Retry saving**, so a retry keeps the
spoken order.

In a Word document a selection is kept as a range of the Word text (`office-range`), checked
against the current revision, so a repeated sentence keeps its occurrence through write-back,
where the Word comment spans that occurrence. The standalone page has no Gateway connection for transcription, so it offers manual review and says
that live speech runs in the OpenReview tab of the Control UI.

General notes are remarks with a `document` anchor. You edit and triage them like other remarks,
they count as open remarks for the verdict, and write-back reports them as skipped.

Recorded speech sessions (`docreview.speech.record`) keep the review-level mode:
`dictation` attaches one remark per mark while the operator speaks; `session` records the
whole review and aligns the transcript to the marks afterwards. Both go through
`alignSpeechToMarks`; a transcript without timestamps yields no claimed mapping. Sessions
carry `retentionDays`; `enforceSpeechRetention` (and every `recordSpeech`) deletes expired
sessions and their buffered audio, and never touches files outside the store root.

## Access control

The Gateway methods (`docreview.*`) are scoped: read methods need `operator.read`, methods that
write need `operator.write`, so a read-only connection can read but cannot triage, decide or
write back.

The Control UI page and the JSON endpoints it uses (`<basePath>/api/...`) are registered as an
HTTP route with `auth: "gateway"` (see `index.ts`). They inherit the **gateway token check
only** and are deliberately _not_ gated by `operator.read`/`operator.write`: any client that
already holds the gateway token can POST to the write endpoints (`/api/annotations`,
`/api/triage`, ...). This is a conscious property of this slice — the page runs in a browser
that carries the token, not an operator scope — so it is documented here rather than worked
around. Narrowing the HTTP surface to operator scopes is stage-2 work.

The page stays honest about that boundary: a 401 or 403 from the Gateway renders as a named
error that points at the signed-in Control UI tab in a secure context (HTTPS/Tailscale Serve
or loopback), never as an empty document list; the empty list stays its own state. The
ingest form accepts only paths that resolve inside `fileRoots` — the same
`resolveWithinRoots` check as chat ingress — and names the refusal otherwise.

## Data

```text
<dataDir>/index.json                                  document list (atomic replace)
<dataDir>/documents/<documentId>/document.json         identity, hashes, sources
<dataDir>/documents/<documentId>/originals/<sha256>…    immutable original bytes
<dataDir>/documents/<documentId>/events.jsonl           append-only review log
<dataDir>/documents/<documentId>/revisions/<id>/…       one directory per revision
<dataDir>/documents/<documentId>/speech/<id>.json       speech sessions (retention-bound)
<dataDir>/documents/<documentId>/preannotation.json     automatic pre-review state (one per document)
```

Nothing is overwritten: a new revision gets a new directory, and the log only appends.
The original bytes are read-only inputs; every write-back produces a separate artifact.
