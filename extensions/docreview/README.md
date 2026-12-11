# OpenReview (plugin id `docreview`)

OpenReview is the review surface for documents that arrive as files: it ingests a document,
keeps an append-only annotation record, lets an agent pre-annotate with the _same_ record
shape a human uses, maps spoken sentences onto annotations, and writes a new revision next
to the untouched original.

The package id is `docreview` (and the package name `@openclaw/docreview`) on purpose:
`openreview.net` is an unrelated academic platform that also answers around this house.
The user-visible label is **OpenReview**.

## Scope of this change

Delivered here:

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

Deliberately left to the next change (named, not implied):

1. the Control UI page/navigation/widget bundle (`package.json#openclaw.controlUi`) —
   `uiCapabilities` is therefore declared as `[]` here and flips with that change;
2. docx write-back as track changes (`w:ins`/`w:del`) plus Word comments, and the
   annotated PDF copy (PDFium bindings in this tree read and render, they do not write);
3. OCR for scanned PDFs (stage 2).

## Data

```text
<dataDir>/index.json                                  document list (atomic replace)
<dataDir>/documents/<documentId>/document.json         identity, hashes, sources
<dataDir>/documents/<documentId>/originals/<sha256>…    immutable original bytes
<dataDir>/documents/<documentId>/events.jsonl           append-only review log
<dataDir>/documents/<documentId>/revisions/<id>/…       one directory per revision
```

Nothing is overwritten: a new revision gets a new directory, and the log only appends.
The original bytes are read-only inputs; every write-back produces a separate artifact.
