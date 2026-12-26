// Shared by the native bundle and the standalone page's inline script.
// Keep this module self-contained. Only the transport and navigation differ;
// live speech exists only where the transport provides a recorder.
export function mountReviewEditor(
  root,
  { client, signal, href, navigate, canWrite: initialWrite, speech: createSpeech, locale },
) {
  const document = root.ownerDocument;
  const window = document.defaultView;
  const listeners = new window.AbortController();
  const on = (node, type, listener) =>
    node.addEventListener(type, listener, { signal: listeners.signal });
  let canWrite = initialWrite;
  let selection = null;
  // On touch the system selects text (long press, handles) without a pointerup; the last
  // passage stays usable until a tap beside the controls dismisses it.
  const coarse = Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  let touching = coarse;
  let dismissing = false;
  let settle = null;
  let touchRead = null;
  let generation = 0;
  let waiting = null;
  let reviewRequest = 0;
  let loadingReview = false;
  let writeVersion = 0;
  let loadingList = false;
  let refreshList = false;
  let writing = false;
  // Shown while speech is being saved before "Einarbeiten" starts the agent.
  let revising = "";
  let prePoll = null;
  const active = () => !signal.aborted && !listeners.signal.aborted;
  const el = (id) => root.querySelector("#" + id);
  const slot = (name) => root.querySelector('[data-slot="' + name + '"]');
  const each = (nodes, run) => nodes.forEach(run);

  const FORMAT_LABELS = {
    text: "Text",
    markdown: "Markdown",
    latex: "LaTeX",
    docx: "Word",
    pdf: "PDF",
  };
  const TOOL_LABELS = {
    highlight: "Highlight",
    underline: "Underline",
    strikethrough: "Strikethrough",
    comment: "Comment",
    note: "Note",
    "text-box": "Text box",
  };
  const TOOLS_REQUIRING_BODY = { comment: true, note: true, "text-box": true };
  const DECISION_LABELS = { accept: "Accept", rework: "Rework", reject: "Reject", hold: "Hold" };
  const DECISION_TONES = {
    accept: "toned-ok",
    rework: "toned-warn",
    reject: "toned-danger",
    hold: "toned-muted",
  };
  const INFO = {
    verdict:
      "Accept is refused while remarks are still open unless you acknowledge them; a rejected remark counts as decided. Write-back applies accepted and edited remarks.",
    speech:
      "Live review records until you stop it: select text to talk about that passage, or speak with nothing selected for general notes. Mark & speak opens the microphone when you select text and saves after a short pause. The Gateway's configured transcription turns speech into text; OpenReview keeps the text, not the audio. With both off, OpenReview never uses the microphone.",
    writeback:
      "Creates a new revision next to the untouched original. Remarks that cannot be placed safely are skipped with a reason. Word and PDF get an annotated copy.",
  };
  // Texts of the editing controls (select, delete, accept queue, undo). English and German.
  const MESSAGES = {
    en: {
      select: "Select",
      selectTip:
        "Select marks (V). Shift or Ctrl+click adds more, click again to switch between overlapping marks, Esc clears.",
      undo: "Undo",
      undoTip: "Undo (Ctrl+Z)",
      redo: "Redo",
      redoTip: "Redo (Ctrl+Shift+Z or Ctrl+Y)",
      deleteSelected: "Delete",
      deleteTip: "Delete the selected marks and their remarks (Del)",
      deleteOne: "Delete",
      deleteOneTip: "Delete this remark and its mark",
      accept: "Accept",
      acceptTip: "Accept: the mark leaves the document, the remark waits for Einarbeiten",
      reject: "Reject",
      rejectTip: "Reject: remove the mark and the remark",
      edit: "Edit",
      unqueue: "Take back",
      unqueueTip: "Show the mark in the document again",
      queued: "Accepted, will be incorporated ({count})",
      queuedNone: "Nothing accepted yet.",
      selected: "{count} selected",
      selectedOne: "1 mark selected",
      deleted: "Deleted {count}. Ctrl+Z restores.",
      accepted: "Accepted. The remark waits for Einarbeiten.",
      rejected: "Rejected.",
      undone: "Undone: {label}",
      redone: "Redone: {label}",
      nothingToUndo: "Nothing to undo.",
      nothingToRedo: "Nothing to redo.",
      undoFailed: "Couldn't undo: {reason}",
      actionDelete: "delete",
      actionAccept: "accept",
      actionReject: "reject",
      actionCreate: "new remark",
      actionEdit: "edit",
      actionUnqueue: "take back",
      actionChange: "change",
      menu: "Actions",
      menuEdit: "Edit remark",
      menuType: "Type",
      menuColor: "Colour",
      menuNoColor: "No colour",
      menuCopy: "Copy text",
      menuHighlight: "Highlight",
      menuUnderline: "Underline",
      menuStrike: "Strikethrough",
      menuComment: "Comment",
      menuCommentNeedsText: "Add remark text first (Edit remark)",
      copied: "Copied.",
      colorYellow: "Yellow",
      colorGreen: "Green",
      colorBlue: "Blue",
      colorPink: "Pink",
      colorOrange: "Orange",
      emptyMarks: "Remove empty marks ({count})",
      emptyMarksTip: "Delete marks that carry no remark text; Ctrl+Z restores them",
      stateNew: "New",
      stateInReview: "In review",
      stateIncorporating: "Being incorporated",
      stateRevised: "Revised, please look",
      stateAccepted: "Accepted",
      stateReturned: "Returned",
      whyNew: "Nothing done yet",
      whyInReview: "{count} open remarks",
      whyInReviewNone: "Looked at, no open remarks",
      whyIncorporating: "{agent} is working on it",
      whyIncorporatingStale: "Einarbeiten without a result so far",
      whyRevised: "New version from {agent}",
      whyRevisedSkipped: "New version: {applied} applied, {skipped} skipped",
      whyNotAcceptedSkipped: "Not accepted, not implemented ({count}): {reason}",
      whyNotAcceptedReopened: "Not accepted: reopened meanwhile",
      whyNotAcceptedDecided: "Not accepted: decided meanwhile",
      whyNotAcceptedExpired: "Not accepted: the request expired",
      whyNotAcceptedMismatch: "Not accepted: request ID missing or mismatched",
      whyAccepted: "Accepted {when}",
      whyAcceptedAuto: "Accepted automatically {when}: every remark applied",
      whyReturned: "Returned {when}",
      sectionWaiting: "Waiting for you",
      sectionWorking: "In progress",
      sectionDone: "Done",
      sectionTechnical: "Technical",
      sectionArchive: "Archive",
      allDone: "All done.",
      archiveEmpty: "The archive is empty.",
      archiveLoading: "Loading archive…",
      archiveFailed: "The archive could not be loaded.",
      retry: "Retry",
      decideAccept: "Accept",
      decideIncorporateAccept: "Incorporate and accept",
      decideIncorporate: "Incorporate only",
      decideReturn: "Return…",
      decideReturnSubmit: "Return",
      decideReturnReason: "Reason (optional), Enter returns",
      decideReopen: "Reopen",
      decideArchive: "Archive",
      decideRestore: "Restore",
      decideWorking: "Being incorporated…",
      decideMore: "More actions",
      decideTip: "{label} (Ctrl+Enter)",
      quickAccept: "Accept",
      quickReopen: "Reopen",
      quickRestore: "Restore",
      bulkCount: "{count} selected",
      bulkClear: "Clear selection",
      selectDoc: "Select {name}",
      openCount: "{count} open",
      byAgent: "From {agent}",
      card: "card",
      chat: "chat",
      noOrigin: "No recorded creator; results go to main",
      acceptedNote: "Accepted. The creator is told in {seconds} s.",
      returnedNote: "Returned. The creator is told in {seconds} s.",
      withdrawn: "Decision withdrawn. Nobody was told.",
      tooLate: "The creator was already told. Use Reopen.",
      reopened: "Reopened.",
      archived: "Archived {count}.",
      restored: "Restored.",
      incorporateStarted: "{agent} incorporates the remarks.",
      incorporateAcceptStarted:
        "{agent} incorporates the remarks; accepted automatically when every remark is applied.",
      feedbackPending: "Creator is told at {time} · Ctrl+Z undoes",
      feedbackSending: "Telling the creator…",
      feedbackDelivered: "Creator informed {time}",
      feedbackDeliveredCard: "Card and creator informed {time}",
      feedbackFailed: "Creator not reached: {reason}",
      feedbackRetry: "Send again",
      feedbackRetrying: "Will retry at {time}",
      changesSummary: "{count} changes since your last look",
      changesShow: "Changes",
      changesClean: "Clean text",
      changeKeep: "Keep",
      changeRevert: "Take back",
      changeReverted: "Taken back (applied with the main button)",
      changesRevertApply: "Take back {count} and accept",
      nextDoc: "Next document",
      touchComment: "Remark",
      touchMore: "More",
      touchClose: "Clear selection",
      touchDeleted: "Deleted {count}.",
      zoomPage: "Enlarge",
      stateReleased: "Released, being sent",
      whyReleased: "Released {when}; main checks and sends",
      decideRelease: "Release and send",
      decideReleased: "Being sent…",
      releasedNote: "Released for sending. main gets it in {seconds} s.",
      mailTo: "To {to} · Subject: {subject}",
      toolTip: "{label} ({key})",
    },
    de: {
      select: "Auswählen",
      selectTip:
        "Markierungen auswählen (V). Umschalt- oder Strg-Klick wählt weitere, erneuter Klick wechselt zwischen überlappenden Markierungen, Esc hebt auf.",
      undo: "Rückgängig",
      undoTip: "Rückgängig (Strg+Z)",
      redo: "Wiederholen",
      redoTip: "Wiederholen (Strg+Umschalt+Z oder Strg+Y)",
      deleteSelected: "Löschen",
      deleteTip: "Ausgewählte Markierungen samt Kommentar löschen (Entf)",
      deleteOne: "Löschen",
      deleteOneTip: "Diesen Kommentar samt Markierung löschen",
      accept: "Annehmen",
      acceptTip: "Annehmen: Die Markierung verschwindet, der Kommentar wartet auf „Einarbeiten“",
      reject: "Ablehnen",
      rejectTip: "Ablehnen: Markierung und Kommentar entfernen",
      edit: "Bearbeiten",
      unqueue: "Zurückholen",
      unqueueTip: "Markierung wieder im Dokument zeigen",
      queued: "Angenommen, wird eingearbeitet ({count})",
      queuedNone: "Noch nichts angenommen.",
      selected: "{count} ausgewählt",
      selectedOne: "1 Markierung ausgewählt",
      deleted: "{count} gelöscht. Strg+Z stellt wieder her.",
      accepted: "Angenommen. Der Kommentar wartet auf „Einarbeiten“.",
      rejected: "Abgelehnt.",
      undone: "Rückgängig: {label}",
      redone: "Wiederholt: {label}",
      nothingToUndo: "Nichts rückgängig zu machen.",
      nothingToRedo: "Nichts zu wiederholen.",
      undoFailed: "Rückgängig nicht möglich: {reason}",
      actionDelete: "Löschen",
      actionAccept: "Annehmen",
      actionReject: "Ablehnen",
      actionCreate: "neuer Kommentar",
      actionEdit: "Bearbeiten",
      actionUnqueue: "Zurückholen",
      actionChange: "Änderung",
      menu: "Aktionen",
      menuEdit: "Kommentar bearbeiten",
      menuType: "Typ",
      menuColor: "Farbe",
      menuNoColor: "Keine Farbe",
      menuCopy: "Text kopieren",
      menuHighlight: "Markieren",
      menuUnderline: "Unterstreichen",
      menuStrike: "Durchstreichen",
      menuComment: "Kommentieren",
      menuCommentNeedsText: "Erst Kommentartext eingeben (Kommentar bearbeiten)",
      copied: "Kopiert.",
      colorYellow: "Gelb",
      colorGreen: "Grün",
      colorBlue: "Blau",
      colorPink: "Rosa",
      colorOrange: "Orange",
      emptyMarks: "Leere Markierungen entfernen ({count})",
      emptyMarksTip: "Markierungen ohne Kommentartext löschen; Strg+Z stellt sie wieder her",
      stateNew: "Neu",
      stateInReview: "In Prüfung",
      stateIncorporating: "Wird eingearbeitet",
      stateRevised: "Überarbeitet, bitte ansehen",
      stateAccepted: "Abgenommen",
      stateReturned: "Zurückgegeben",
      whyNew: "Noch nichts gemacht",
      whyInReview: "{count} offene Anmerkungen",
      whyInReviewNone: "Angesehen, keine offenen Anmerkungen",
      whyIncorporating: "{agent} arbeitet daran",
      whyIncorporatingStale: "Einarbeiten bisher ohne Ergebnis",
      whyRevised: "Neue Fassung von {agent}",
      whyRevisedSkipped: "Neue Fassung: {applied} umgesetzt, {skipped} übersprungen",
      whyNotAcceptedSkipped: "Nicht abgenommen, nicht umgesetzt ({count}): {reason}",
      whyNotAcceptedReopened: "Nicht abgenommen: zwischenzeitlich wieder geöffnet",
      whyNotAcceptedDecided: "Nicht abgenommen: zwischenzeitlich entschieden",
      whyNotAcceptedExpired: "Nicht abgenommen: Anfrage abgelaufen",
      whyNotAcceptedMismatch: "Nicht abgenommen: Anfrage-ID fehlt oder stimmt nicht überein",
      whyAccepted: "Abgenommen {when}",
      whyAcceptedAuto: "Automatisch abgenommen {when}: alle Anmerkungen umgesetzt",
      whyReturned: "Zurückgegeben {when}",
      sectionWaiting: "Wartet auf dich",
      sectionWorking: "In Arbeit",
      sectionDone: "Erledigt",
      sectionTechnical: "Technisch",
      sectionArchive: "Archiv",
      allDone: "Alles erledigt.",
      archiveEmpty: "Das Archiv ist leer.",
      archiveLoading: "Archiv wird geladen…",
      archiveFailed: "Archiv konnte nicht geladen werden.",
      retry: "Erneut versuchen",
      decideAccept: "Abnehmen",
      decideIncorporateAccept: "Einarbeiten und abnehmen",
      decideIncorporate: "Nur einarbeiten",
      decideReturn: "Zurückgeben…",
      decideReturnSubmit: "Zurückgeben",
      decideReturnReason: "Grund (optional), Enter gibt zurück",
      decideReopen: "Wieder öffnen",
      decideArchive: "Archivieren",
      decideRestore: "Wiederherstellen",
      decideWorking: "Wird eingearbeitet…",
      decideMore: "Weitere Aktionen",
      decideTip: "{label} (Strg+Enter)",
      quickAccept: "Abnehmen",
      quickReopen: "Wieder öffnen",
      quickRestore: "Wiederherstellen",
      bulkCount: "{count} ausgewählt",
      bulkClear: "Auswahl aufheben",
      selectDoc: "{name} auswählen",
      openCount: "{count} offen",
      byAgent: "Von {agent}",
      card: "Karte",
      chat: "Chat",
      noOrigin: "Kein Ersteller erfasst; Rückmeldung geht an main",
      acceptedNote: "Abgenommen. Der Ersteller wird in {seconds} s informiert.",
      returnedNote: "Zurückgegeben. Der Ersteller wird in {seconds} s informiert.",
      withdrawn: "Entscheidung zurückgenommen. Niemand wurde informiert.",
      tooLate: "Der Ersteller ist schon informiert. Nutze „Wieder öffnen“.",
      reopened: "Wieder geöffnet.",
      archived: "{count} archiviert.",
      restored: "Wiederhergestellt.",
      incorporateStarted: "{agent} arbeitet die Anmerkungen ein.",
      incorporateAcceptStarted:
        "{agent} arbeitet die Anmerkungen ein; abgenommen wird automatisch, wenn alle umgesetzt sind.",
      feedbackPending: "Ersteller wird um {time} informiert · Strg+Z nimmt zurück",
      feedbackSending: "Ersteller wird informiert…",
      feedbackDelivered: "Ersteller informiert {time}",
      feedbackDeliveredCard: "Karte und Ersteller informiert {time}",
      feedbackFailed: "Ersteller nicht erreicht: {reason}",
      feedbackRetry: "Erneut senden",
      feedbackRetrying: "Neuer Versuch um {time}",
      changesSummary: "{count} Änderungen seit deinem letzten Blick",
      changesShow: "Änderungen",
      changesClean: "Reinfassung",
      changeKeep: "Behalten",
      changeRevert: "Zurücknehmen",
      changeReverted: "Zurückgenommen (wird mit dem Hauptknopf angewendet)",
      changesRevertApply: "{count} zurücknehmen und abnehmen",
      nextDoc: "Nächstes Dokument",
      touchComment: "Vermerk",
      touchMore: "Mehr",
      touchClose: "Auswahl aufheben",
      touchDeleted: "{count} gelöscht.",
      zoomPage: "Vergrößern",
      stateReleased: "Freigegeben, wird gesendet",
      whyReleased: "Freigegeben {when}; main prüft und sendet",
      decideRelease: "Freigeben und senden",
      decideReleased: "Wird gesendet…",
      releasedNote: "Zum Senden freigegeben. main erhält es in {seconds} s.",
      mailTo: "An {to} · Betreff: {subject}",
      toolTip: "{label} ({key})",
    },
  };
  function uiLocale() {
    // The host's locale first; on the standalone page the browser language, since the
    // page's own lang attribute is fixed.
    const value =
      locale ||
      (window.navigator && window.navigator.language) ||
      (document.documentElement && document.documentElement.lang) ||
      "en";
    return String(value).toLowerCase().startsWith("de") ? "de" : "en";
  }
  function t(key, params) {
    const catalog = MESSAGES[uiLocale()] || MESSAGES.en;
    const text = catalog[key] ?? MESSAGES.en[key] ?? key;
    return params
      ? text.replace(/\{(\w+)\}/gu, (match, name) =>
          params[name] === undefined ? match : String(params[name]),
        )
      : text;
  }
  const IS_MAC = /Mac|iPhone|iPad/u.test((window.navigator && window.navigator.platform) || "");
  function shortcutTip(text) {
    return IS_MAC
      ? text.replace(/Strg|Ctrl/gu, "\u2318").replace(/Umschalt|Shift/gu, "\u21e7")
      : text;
  }
  const ICONS = {
    check:
      '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-check"></use></svg>',
    x: '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-x"></use></svg>',
    pencil:
      '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-pencil"></use></svg>',
    trash:
      '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-trash"></use></svg>',
    back: '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-undo"></use></svg>',
  };
  const state = {
    documentId: null,
    documents: [],
    tool: "highlight",
    review: null,
    view: "pages",
    verdictChoice: null,
    editingId: null,
    statusTimer: null,
    // Last pre-review state of the open document (docreview.preannotation.status).
    preannotation: null,
    // Marks picked with the selection tool or by clicking a mark.
    selected: new Set(),
    // Where the last click landed and which of its overlapping marks it picked.
    cycle: null,
  };
  // Undo and redo steps of the open document: each holds the changes that revert it.
  let undoStack = [];
  let redoStack = [];
  // The rendered pages of the open PDF. Images load as pages scroll into view and
  // never outlive the document they were requested for.
  let pdfPages = null;
  const SPEECH_VIA = { live: "session-audio", mark: "dictation" };
  const live = {
    mode: "manual",
    phase: "idle",
    // New audio binds to this target; results keep the target they were captured for.
    target: null,
    general: null,
    interim: "",
    // Targets whose provider text is still arriving, current or not.
    captions: new Set(),
    error: "",
    // Targets whose save failed; their later segments wait behind it until Retry.
    blocked: new Set(),
    // Targets with segments still to save, blocked or not; emptied as they save.
    open: new Set(),
  };
  const speech = createSpeech
    ? createSpeech({
        onPartial: showInterim,
        onFinal: saveSpoken,
        onLevel: showLevel,
        onPhase(phase) {
          live.phase = phase;
          renderLive();
        },
        onPause() {
          if (live.mode === "mark") {
            void finishMarkCapture();
          }
        },
        onIdle() {
          if (live.mode === "mark") {
            void finishMarkCapture();
          }
        },
        onError(reason, stopped, target) {
          live.error = reason;
          if (target) {
            target.interim = "";
            live.interim = "";
            live.captions.delete(target);
            decorateLive();
          }
          // A late failure of an earlier recording leaves the running one alone.
          if (stopped && live.mode !== "manual") {
            stopSpeech();
          }
          renderLive();
        },
      })
    : null;

  function show(node, visible) {
    if (node) {
      node.hidden = !visible;
    }
  }
  // `holdMs` keeps a note (with its Undo button) across the switch to the next document.
  function status(text, holdMs) {
    const node = el("app-status");
    node.textContent = text;
    if (state.statusTimer) {
      window.clearTimeout(state.statusTimer);
    }
    state.statusHoldUntil = holdMs ? Date.now() + holdMs : 0;
    state.statusTimer = window.setTimeout(function () {
      if (active()) {
        node.textContent = "";
      }
    }, holdMs || 6000);
  }

  function setRegion(name, mode, message) {
    const node = root.querySelector('[data-region="' + name + '"]');
    node.setAttribute("data-state", mode);
    node.setAttribute("aria-busy", mode === "loading" ? "true" : "false");
    each(["empty", "loading", "error", "ready"], function (candidate) {
      show(node.querySelector('[data-slot="' + candidate + '"]'), candidate === mode);
    });
    if (mode === "empty" && typeof message === "string") {
      const empty = node.querySelector('[data-slot="empty"]');
      if (empty) {
        empty.textContent = message;
      }
    }
    if (mode === "error") {
      const text = node.querySelector('[data-slot="error"] .error-text');
      if (text) {
        text.textContent = message || "The request failed.";
      }
    }
  }
  function setReviewFailure(message) {
    setRegion("review", "error", message);
    setRegion("remarks", "error", message);
    setRegion("verdict", "error", message);
  }

  function formatLabel(format) {
    return FORMAT_LABELS[format] || String(format || "").toUpperCase();
  }
  function toolLabel(tool) {
    return TOOL_LABELS[tool] || tool;
  }
  function shortId(id) {
    return typeof id === "string" ? id.slice(0, 12) : "";
  }
  function clip(text, max) {
    return text.length > max ? text.slice(0, max - 1) + "\u2026" : text;
  }
  function shortDate(iso) {
    const at = new Date(iso);
    if (!Number.isFinite(at.getTime())) {
      return "";
    }
    return at.toLocaleDateString("en", { day: "numeric", month: "short" });
  }
  // Where a remark sits in the previewed text: a text range, or a range of the Word text
  // the preview shows (the same extraction write-back uses).
  function spanOf(anchor) {
    if (!anchor) {
      return null;
    }
    if (anchor.kind === "text-quote") {
      return anchor.range || null;
    }
    return anchor.kind === "office-range" && anchor.part === "word/document.xml"
      ? { start: anchor.start, end: anchor.end }
      : null;
  }
  function occurrenceOf(quote, range) {
    const text = state.review && typeof state.review.text === "string" ? state.review.text : "";
    if (!range || !text) {
      return null;
    }
    let count = 0;
    let index = 0;
    for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + quote.length)) {
      count += 1;
      if (at <= range.start) {
        index = count;
      }
    }
    return count > 1 && index > 0 ? { index, count } : null;
  }
  function isSpoken(annotation) {
    return annotation.via === "dictation" || annotation.via === "session-audio";
  }
  function isGeneral(annotation) {
    return annotation.anchor && annotation.anchor.kind === "document";
  }
  function isOpen(annotation) {
    return (
      !annotation.deletedAt && annotation.resolution === "open" && annotation.triage !== "rejected"
    );
  }
  // Shown as a mark in the document: not deleted, not rejected, not accepted with one click.
  function isShown(annotation) {
    return !annotation.deletedAt && annotation.triage !== "rejected" && !isQueued(annotation);
  }
  function isQueued(annotation) {
    return (
      Boolean(annotation.queuedAt) &&
      !annotation.deletedAt &&
      annotation.resolution === "open" &&
      (annotation.triage === "accepted" || annotation.triage === "edited")
    );
  }
  function findAnnotation(annotationId) {
    return ((state.review && state.review.annotations) || []).find(
      (entry) => entry.id === annotationId,
    );
  }
  function openCount() {
    return state.review && Array.isArray(state.review.annotations)
      ? state.review.annotations.filter(isOpen).length
      : 0;
  }

  function errorMessage(error) {
    return error?.message || "OpenReview request failed.";
  }

  async function loadDocuments(background = false) {
    if (!active()) {
      return;
    }
    if (loadingList) {
      refreshList = true;
      return;
    }
    loadingList = true;
    const version = writeVersion;
    if (!background) {
      setRegion("documents", "loading");
      el("documents-refresh").disabled = true;
    }
    try {
      const rows = await client.list();
      if (!active()) {
        return;
      }
      if (
        background &&
        (writing ||
          version !== writeVersion ||
          document.hidden ||
          JSON.stringify(rows) === JSON.stringify(state.documents))
      ) {
        return;
      }
      state.documents = rows;
      renderDocumentList();
      // The list always shows its sections ("Alles erledigt", archive), even when empty.
      setRegion("documents", rows.length || client.archived ? "ready" : "empty");
      if (background && state.review) {
        renderDecision();
      }
    } catch (error) {
      if (active() && !background) {
        setRegion("documents", "error", errorMessage(error));
      }
    } finally {
      if (active()) {
        loadingList = false;
        el("documents-refresh").disabled = false;
        if (refreshList) {
          refreshList = false;
          void loadDocuments();
        }
      }
    }
  }

  // An agent can edit a remark or change a decision without moving the revision.
  // Read both views independently of list counts. Never replay a write.
  let syncTimer = null;
  let syncing = false;
  function scheduleSync() {
    window.clearTimeout(syncTimer);
    if (active() && !document.hidden && !syncing) {
      syncTimer = window.setTimeout(syncReviews, 5000);
    }
  }

  async function syncReviews() {
    if (!active() || syncing || document.hidden) {
      return;
    }
    syncing = true;
    try {
      if (!writing) {
        await Promise.all([
          !loadingList ? loadDocuments(true) : Promise.resolve(),
          state.review && !loadingReview
            ? loadReview(state.documentId, null, true, true)
            : Promise.resolve(),
        ]);
      }
    } finally {
      syncing = false;
      scheduleSync();
    }
  }

  on(document, "visibilitychange", () => {
    window.clearTimeout(syncTimer);
    void syncReviews();
  });
  on(signal, "abort", () => window.clearTimeout(syncTimer));

  // A completion belongs to this selection, even if the user goes A -> B -> A.
  async function write(run, success, failure) {
    if (!canWrite || writing || !active()) {
      return;
    }
    const owner = generation;
    writeVersion++;
    writing = true;
    updateControls();
    try {
      const result = await run();
      if (active() && generation === owner) {
        success(result);
      }
    } catch (error) {
      if (active() && generation === owner) {
        failure(errorMessage(error));
      }
    } finally {
      if (active() && generation === owner) {
        writing = false;
        updateControls();
      }
    }
  }

  function ingest() {
    if (!canWrite || writing || !active()) {
      return;
    }
    const input = el("ingest-path");
    const error = slot("ingest-error");
    error.textContent = "";
    const path = input.value.trim();
    if (path.length === 0) {
      error.textContent = "Enter the absolute path of a file to review.";
      input.focus();
      return;
    }

    el("ingest-submit").textContent = "Ingesting…";
    void write(
      () => client.ingest(path),
      (result) => {
        el("ingest-submit").textContent = "Ingest";
        input.value = "";
        status("Ingested " + result.name + ".");
        void loadDocuments();
        navigate(result.documentId);
      },
      (reason) => {
        el("ingest-submit").textContent = "Ingest";
        error.textContent = reason;
        input.focus();
      },
    );
  }

  // ---- Review status: list sections, one main decision, feedback line, change view ----

  const STATE_TONES = {
    new: "info",
    "in-review": "warn",
    incorporating: "muted",
    revised: "accent",
    accepted: "ok",
    returned: "danger",
    released: "accent",
  };
  const STATE_KEYS = {
    new: "stateNew",
    "in-review": "stateInReview",
    incorporating: "stateIncorporating",
    revised: "stateRevised",
    accepted: "stateAccepted",
    returned: "stateReturned",
    released: "stateReleased",
  };
  const SECTION_ORDER = ["waiting", "working", "done", "technical"];
  const selectedDocs = new Set();
  const archive = { open: false, rows: null, loading: false, error: "" };
  let lastDecision = null;
  let changeView = null;

  // Rows from older servers carry no state: they count as open reviews.
  function reviewOf(entry) {
    if (entry && entry.review && entry.review.state) {
      return entry.review;
    }
    const open = (entry && entry.openAnnotations) || 0;
    return { state: open ? "in-review" : "new", group: "waiting", openAnnotations: open };
  }
  function titleOf(entry) {
    return (entry && (entry.title || entry.name)) || "Untitled document";
  }
  function clock(iso) {
    const at = new Date(iso);
    return Number.isFinite(at.getTime())
      ? at.toLocaleTimeString(uiLocale(), { hour: "2-digit", minute: "2-digit" })
      : "";
  }
  function when(iso) {
    const at = new Date(iso);
    if (!Number.isFinite(at.getTime())) {
      return "";
    }
    const today = new Date().toDateString() === at.toDateString();
    return today
      ? clock(iso)
      : at.toLocaleDateString(uiLocale(), { day: "numeric", month: "short" }) + " " + clock(iso);
  }
  function stateChip(review) {
    const chip = document.createElement("span");
    chip.className = "state-chip";
    chip.dataset.tone = STATE_TONES[review.state] || "muted";
    chip.textContent = t(STATE_KEYS[review.state] || "stateNew");
    return chip;
  }
  function agentName(entry) {
    return (
      (entry && entry.context && entry.context.agentId) ||
      (entry && entry.origin && entry.origin.agentId) ||
      "main"
    );
  }
  // One line: why the document is in its state.
  function whyLine(entry) {
    const review = reviewOf(entry);
    const line = stateLine(review, entry);
    const missed = review.notAccepted;
    if (!missed || (review.state !== "in-review" && review.state !== "revised")) {
      return line;
    }
    const key = {
      skipped: "whyNotAcceptedSkipped",
      reopened: "whyNotAcceptedReopened",
      decided: "whyNotAcceptedDecided",
      expired: "whyNotAcceptedExpired",
      requestMismatch: "whyNotAcceptedMismatch",
    }[missed.reason];
    return line + " · " + t(key, { count: missed.count, reason: missed.first });
  }
  function stateLine(review, entry) {
    const agent = agentName(entry);
    switch (review.state) {
      case "in-review":
        return review.openAnnotations
          ? t("whyInReview", { count: review.openAnnotations })
          : t("whyInReviewNone");
      case "incorporating":
        return t("whyIncorporating", { agent });
      case "revised":
        return review.skipped
          ? t("whyRevisedSkipped", { applied: review.applied || 0, skipped: review.skipped })
          : t("whyRevised", { agent });
      case "accepted":
        return t(review.verdict && review.verdict.auto ? "whyAcceptedAuto" : "whyAccepted", {
          when: when(review.since),
        });
      case "released":
        return t("whyReleased", { when: when(review.since) });
      case "returned":
        return (
          t("whyReturned", { when: when(review.since) }) +
          (review.verdict && review.verdict.note ? ": " + review.verdict.note : "")
        );
      default:
        return review.incorporate && review.incorporate.stale
          ? t("whyIncorporatingStale")
          : t("whyNew");
    }
  }
  function feedbackText(feedback) {
    if (!feedback) {
      return null;
    }
    switch (feedback.state) {
      case "pending":
        return feedback.attempts
          ? {
              text:
                t("feedbackFailed", { reason: feedback.lastError || "?" }) +
                " · " +
                t("feedbackRetrying", { time: clock(feedback.notBefore) }),
              tone: "danger",
              retry: true,
            }
          : { text: t("feedbackPending", { time: clock(feedback.notBefore) }), undo: true };
      case "sending":
        return { text: t("feedbackSending") };
      case "delivered":
        return {
          text: t(
            feedback.target && feedback.target.kind === "card"
              ? "feedbackDeliveredCard"
              : "feedbackDelivered",
            {
              time: clock(feedback.deliveredAt),
            },
          ),
        };
      case "failed":
        return {
          text: t("feedbackFailed", { reason: feedback.lastError || "?" }),
          tone: "danger",
          retry: true,
        };
      default:
        return null;
    }
  }

  // Order the reviewer works through: waiting first (revised, in review, new), oldest first.
  function sortedRows(rows) {
    const rank = { revised: 0, "in-review": 1, new: 2, incorporating: 3, returned: 4, accepted: 5 };
    return rows.toSorted(function (a, b) {
      const ra = reviewOf(a);
      const rb = reviewOf(b);
      return (
        (rank[ra.state] ?? 9) - (rank[rb.state] ?? 9) ||
        String(ra.since || a.createdAt).localeCompare(String(rb.since || b.createdAt))
      );
    });
  }
  function sectionRows() {
    const sections = { waiting: [], working: [], done: [], technical: [] };
    for (const entry of state.documents) {
      // The same document in another format is reached through its group's format switch.
      if (entry.siblingOf) {
        continue;
      }
      const group = reviewOf(entry).group;
      (sections[group] || sections.waiting).push(entry);
    }
    for (const name of SECTION_ORDER) {
      sections[name] = sortedRows(sections[name]);
    }
    return sections;
  }
  // The order J/K and "next" follow: the visible sections top to bottom.
  function navigationOrder() {
    const sections = sectionRows();
    return [...sections.waiting, ...sections.working, ...sections.done, ...sections.technical];
  }
  function waitingIds(exceptId) {
    const open = state.documents.find((entry) => entry.id === exceptId);
    const skip = new Set([exceptId, open && open.siblingOf].filter(Boolean));
    return sectionRows()
      .waiting.map((entry) => entry.id)
      .filter((id) => !skip.has(id));
  }

  function renderDocumentList() {
    const host = el("documents");
    host.replaceChildren();
    const sections = sectionRows();
    for (const name of SECTION_ORDER) {
      const rows = sections[name];
      if (name !== "waiting" && rows.length === 0) {
        continue;
      }
      const collapsible = name === "done" || name === "technical";
      const section = document.createElement(collapsible ? "details" : "section");
      section.className = "doc-section doc-section-" + name;
      section.dataset.section = name;
      const heading = document.createElement(collapsible ? "summary" : "h3");
      const label =
        name === "waiting"
          ? t("sectionWaiting")
          : name === "working"
            ? t("sectionWorking")
            : name === "done"
              ? t("sectionDone")
              : t("sectionTechnical");
      heading.append(label + " ");
      const count = document.createElement("span");
      count.className = "count";
      count.textContent = "(" + rows.length + ")";
      heading.appendChild(count);
      section.appendChild(heading);
      if (name === "waiting" && rows.length === 0) {
        const done = document.createElement("p");
        done.className = "doc-done-all";
        done.textContent = t("allDone");
        section.appendChild(done);
      } else {
        const list = document.createElement("ul");
        list.className = "doc-list";
        rows.forEach((entry) => list.appendChild(documentRow(entry)));
        section.appendChild(list);
      }
      if (collapsible && rows.some((entry) => entry.id === state.documentId)) {
        section.open = true;
      }
      host.appendChild(section);
    }
    host.appendChild(archiveSection());
    renderBulk();
    markSelectedDocument();
    syncDocsToggle();
  }

  function documentRow(entry) {
    const review = reviewOf(entry);
    const item = document.createElement("li");
    item.className = "doc-row";
    item.dataset.state = review.state;
    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "doc-check";
    check.checked = selectedDocs.has(entry.id);
    check.setAttribute("aria-label", t("selectDoc", { name: titleOf(entry) }));
    check.disabled = !canWrite;
    check.addEventListener("change", function () {
      if (check.checked) {
        selectedDocs.add(entry.id);
      } else {
        selectedDocs.delete(entry.id);
      }
      renderBulk();
    });
    const button = document.createElement("a");
    button.href = href(entry.id);
    button.className = "doc-item";
    button.dataset.id = entry.id;
    const top = document.createElement("span");
    top.className = "doc-item-top";
    const name = document.createElement("span");
    name.className = "doc-name";
    name.textContent = titleOf(entry);
    name.title =
      titleOf(entry) + (entry.name && entry.name !== entry.title ? " \u2014 " + entry.name : "");
    top.appendChild(name);
    button.appendChild(top);
    if (entry.title && entry.name && entry.title !== entry.name) {
      const file = document.createElement("span");
      file.className = "doc-file";
      file.textContent = entry.name;
      button.appendChild(file);
    }
    const meta = document.createElement("span");
    meta.className = "doc-item-meta";
    const parts = [whyLine(entry)];
    const line = feedbackText(entry.feedback);
    if (line && review.group !== "waiting") {
      parts.push(line.text);
      if (line.tone === "danger") {
        meta.classList.add("has-open");
      }
    } else if (review.state === "in-review" && review.openAnnotations) {
      meta.classList.add("has-open");
    }
    // Older rows: keep the open count visible.
    if (!entry.review && typeof entry.openAnnotations === "number" && entry.openAnnotations > 0) {
      parts.push(entry.openAnnotations + " open");
    }
    if (entry.formats && entry.formats.length > 1) {
      parts.unshift(entry.formats.map((member) => formatLabel(member.format)).join(" + "));
    }
    meta.append(stateChip(review), " " + parts.filter(Boolean).join(" \u00b7 "));
    button.appendChild(meta);
    button.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) {
        return;
      }
      event.preventDefault();
      if (active()) {
        navigate(entry.id);
      }
    });
    item.appendChild(check);
    item.appendChild(button);
    const quick = quickAction(entry);
    if (quick && canWrite) {
      const action = document.createElement("button");
      action.type = "button";
      action.className = "doc-quick";
      action.textContent = quick.label;
      action.title = quick.label + ": " + titleOf(entry);
      action.addEventListener("click", function () {
        quick.run();
      });
      item.appendChild(action);
    }
    return item;
  }

  function quickAction(entry) {
    const review = reviewOf(entry);
    if (review.group === "waiting" || review.group === "technical") {
      return { label: t("quickAccept"), run: () => decideAccept([entry.id]) };
    }
    if (review.state === "accepted" || review.state === "returned") {
      return { label: t("quickReopen"), run: () => decideReopen([entry.id]) };
    }
    return null;
  }

  function archiveSection() {
    const section = document.createElement("details");
    section.className = "doc-section doc-section-archive";
    section.dataset.section = "archive";
    section.open = archive.open;
    const heading = document.createElement("summary");
    heading.textContent =
      t("sectionArchive") + (archive.rows ? " (" + archive.rows.length + ")" : "");
    section.appendChild(heading);
    section.addEventListener("toggle", function () {
      archive.open = section.open;
      if (section.open && !archive.rows && !archive.loading) {
        void loadArchive();
      }
    });
    if (archive.loading) {
      const note = document.createElement("p");
      note.className = "region-note";
      note.textContent = t("archiveLoading");
      section.appendChild(note);
    } else if (archive.error) {
      const box = document.createElement("div");
      box.className = "region-error";
      const text = document.createElement("p");
      text.className = "error-text";
      text.textContent = t("archiveFailed");
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = t("retry");
      retry.addEventListener("click", () => void loadArchive());
      box.append(text, retry);
      section.appendChild(box);
    } else if (archive.rows && archive.rows.length === 0) {
      const note = document.createElement("p");
      note.className = "region-note";
      note.textContent = t("archiveEmpty");
      section.appendChild(note);
    } else if (archive.rows) {
      const list = document.createElement("ul");
      list.className = "doc-list";
      for (const entry of archive.rows) {
        const item = document.createElement("li");
        item.className = "doc-row";
        const label = document.createElement("span");
        label.className = "doc-item";
        const name = document.createElement("span");
        name.className = "doc-name";
        name.textContent = entry.name;
        const meta = document.createElement("span");
        meta.className = "doc-item-meta mono";
        meta.textContent = when(entry.archivedAt);
        label.append(name, meta);
        item.append(document.createElement("span"), label);
        if (canWrite && client.restore) {
          const restore = document.createElement("button");
          restore.type = "button";
          restore.className = "doc-quick";
          restore.textContent = t("quickRestore");
          restore.addEventListener("click", () => decideRestore(entry.id));
          item.appendChild(restore);
        }
        list.appendChild(item);
      }
      section.appendChild(list);
    }
    return section;
  }

  async function loadArchive() {
    if (!client.archived) {
      archive.rows = [];
      renderDocumentList();
      return;
    }
    archive.loading = true;
    archive.error = "";
    renderDocumentList();
    try {
      archive.rows = (await client.archived()).archived || [];
    } catch (error) {
      archive.error = errorMessage(error);
    } finally {
      archive.loading = false;
      if (active()) {
        renderDocumentList();
      }
    }
  }

  function renderBulk() {
    const bar = el("doc-bulk");
    if (!bar) {
      return;
    }
    for (const id of Array.from(selectedDocs)) {
      if (!state.documents.some((entry) => entry.id === id)) {
        selectedDocs.delete(id);
      }
    }
    show(bar, selectedDocs.size > 0 && canWrite);
    slot("bulk-count").textContent = t("bulkCount", { count: selectedDocs.size });
    const labels = {
      accept: t("decideAccept"),
      archive: t("decideArchive"),
      reopen: t("decideReopen"),
    };
    each(bar.querySelectorAll("[data-bulk]"), function (button) {
      const kind = button.dataset.bulk;
      if (labels[kind]) {
        button.textContent = labels[kind];
      } else {
        button.setAttribute("aria-label", t("bulkClear"));
        button.title = t("bulkClear");
      }
      button.disabled = writing;
    });
  }

  function markSelectedDocument() {
    const open = state.documents.find((entry) => entry.id === state.documentId);
    const shownId = (open && open.siblingOf) || state.documentId;
    each(root.querySelectorAll(".doc-item"), function (button) {
      if (button.dataset.id && button.dataset.id === shownId) {
        button.setAttribute("aria-current", "true");
      } else {
        button.removeAttribute("aria-current");
      }
    });
  }

  // ---- The decision in the document head ----

  function hasIncorporatable(review) {
    return Boolean(
      review &&
      (review.annotations || []).some(
        (entry) => isOpen(entry) && (entry.triage === "accepted" || entry.triage === "edited"),
      ),
    );
  }
  function canIncorporate(review) {
    return Boolean(
      canWrite &&
      client.dockAvailable &&
      review &&
      review.origin &&
      review.reviewToken &&
      ["text", "markdown", "latex"].includes(review.document && review.document.format),
    );
  }
  function currentRow() {
    return state.documents.find((entry) => entry.id === state.documentId) || null;
  }
  // The one action that fits the state; everything else is in the menu.
  function primaryDecision() {
    const review = state.review;
    const docState = (review && review.status) || reviewOf(currentRow());
    const reverts = changeView && changeView.reverted.size;
    if (docState.state === "incorporating") {
      return { kind: "working", label: t("decideWorking"), disabled: true };
    }
    if (docState.state === "accepted") {
      return { kind: "archive", label: t("decideArchive") };
    }
    if (docState.state === "returned") {
      return { kind: "reopen", label: t("decideReopen") };
    }
    if (docState.state === "released") {
      return { kind: "working", label: t("decideReleased"), disabled: true };
    }
    const mail = (review && review.mail) || (currentRow() && currentRow().mail);
    if (mail && client.release && !reverts && !hasIncorporatable(review)) {
      return { kind: "release", label: t("decideRelease") };
    }
    if (reverts) {
      return { kind: "revert-accept", label: t("changesRevertApply", { count: reverts }) };
    }
    if (hasIncorporatable(review) && canIncorporate(review)) {
      return { kind: "incorporate-accept", label: t("decideIncorporateAccept") };
    }
    return { kind: "accept", label: t("decideAccept") };
  }
  function menuDecisions(primary) {
    const review = state.review;
    const docState = (review && review.status) || reviewOf(currentRow());
    const items = [];
    const decided = docState.state === "accepted" || docState.state === "returned";
    if (primary.kind !== "accept" && !decided) {
      items.push({ kind: "accept", label: t("decideAccept") });
    }
    if (!decided && hasIncorporatable(review) && canIncorporate(review)) {
      items.push({ kind: "incorporate", label: t("decideIncorporate") });
    }
    if (!decided) {
      items.push({ kind: "return", label: t("decideReturn"), tone: "danger" });
    }
    if (decided && primary.kind !== "reopen") {
      items.push({ kind: "reopen", label: t("decideReopen") });
    }
    if (primary.kind !== "archive") {
      items.push({ kind: "archive", label: t("decideArchive") });
    }
    if (waitingIds(state.documentId).length) {
      items.push({ kind: "next", label: t("nextDoc") + " (J)" });
    }
    return items;
  }

  function renderDecision() {
    const review = state.review;
    const box = slot("decide");
    if (!box) {
      return;
    }
    const row = currentRow();
    const docState = (review && review.status) || reviewOf(row);
    const chip = slot("document-state");
    const fresh = stateChip(docState);
    chip.dataset.tone = fresh.dataset.tone;
    chip.textContent = fresh.textContent;
    chip.hidden = false;
    slot("document-state-why").textContent = whyLine({
      ...row,
      ...review,
      review: docState,
      context: review.context || (row && row.context),
    });
    renderContext(review.context || (row && row.context));
    renderFormats(row);
    show(box, Boolean(client.accept));
    const primary = primaryDecision();
    const button = el("decide-primary");
    button.textContent = primary.label;
    button.dataset.kind = primary.kind;
    button.title = shortcutTip(t("decideTip", { label: primary.label }));
    button.disabled = !canWrite || writing || Boolean(primary.disabled);
    const more = el("decide-more");
    more.setAttribute("aria-label", t("decideMore"));
    more.title = t("decideMore");
    more.disabled = !canWrite || writing;
    const menu = el("decide-menu");
    if (!menu.hidden) {
      fillDecisionMenu(primary);
    }
    el("return-reason").placeholder = t("decideReturnReason");
    el("return-submit").textContent = t("decideReturnSubmit");
    renderFeedbackLine(review.feedback || (row && row.feedback));
    const mail = review.mail || (row && row.mail);
    if (mail && primary.kind === "release" && !slot("feedback-line").textContent) {
      slot("feedback-line").textContent = t("mailTo", {
        to: mail.to.join(", ") + (mail.cc ? " (Cc " + mail.cc.join(", ") + ")" : ""),
        subject: mail.subject,
      });
    }
  }

  // One document in several formats: switch between them; a decision covers all.
  function renderFormats(row) {
    const node = slot("document-formats");
    if (!node) {
      return;
    }
    node.replaceChildren();
    const formats = row && row.formats;
    show(node, Boolean(formats && formats.length > 1));
    if (!formats || formats.length < 2) {
      return;
    }
    formats.forEach(function (member, index) {
      if (index) {
        node.append(" \u00b7 ");
      }
      if (member.id === state.documentId) {
        const current = document.createElement("b");
        current.textContent = formatLabel(member.format);
        node.appendChild(current);
        return;
      }
      const link = document.createElement("a");
      link.href = href(member.id);
      link.textContent = formatLabel(member.format);
      link.addEventListener("click", function (event) {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.button) {
          return;
        }
        event.preventDefault();
        navigate(member.id);
      });
      node.appendChild(link);
    });
  }

  function renderContext(context) {
    const line = slot("doc-context");
    line.replaceChildren();
    if (!context) {
      show(line, false);
      return;
    }
    line.append(context.fallback ? t("noOrigin") : t("byAgent", { agent: context.agentId }));
    if (context.cardLink) {
      line.append(" \u00b7 ");
      const card = document.createElement("a");
      card.href = context.cardLink;
      card.textContent = context.cardTitle
        ? t("card") + " \u201e" + clip(context.cardTitle, 70) + "\u201c"
        : t("card");
      line.appendChild(card);
    }
    if (context.chatLink) {
      line.append(" \u00b7 ");
      const chat = document.createElement("a");
      chat.href = context.chatLink;
      chat.textContent = t("chat");
      line.appendChild(chat);
    }
    if (context.ask) {
      line.append(" \u00b7 ");
      const ask = document.createElement("q");
      ask.textContent = clip(context.ask, 200);
      line.appendChild(ask);
    }
    show(line, true);
  }

  function renderFeedbackLine(feedback) {
    const node = slot("feedback-line");
    node.replaceChildren();
    node.removeAttribute("data-tone");
    const line = feedbackText(feedback);
    if (!line) {
      return;
    }
    node.append(line.text);
    if (line.tone) {
      node.dataset.tone = line.tone;
    }
    if (line.retry && canWrite && client.retryFeedback) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = t("feedbackRetry");
      retry.addEventListener("click", function () {
        void write(
          () => client.retryFeedback(feedback.id),
          () => window.setTimeout(() => void refreshAll(), 1500),
          (reason) => status(reason),
        );
      });
      node.appendChild(retry);
    }
  }

  function fillDecisionMenu(primary) {
    const menu = el("decide-menu");
    menu.replaceChildren();
    for (const item of menuDecisions(primary)) {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.textContent = item.label;
      if (item.tone) {
        button.dataset.tone = item.tone;
      }
      button.addEventListener("click", function () {
        closeDecisionMenu();
        runDecision(item.kind);
      });
      menu.appendChild(button);
    }
  }
  function openDecisionMenu() {
    const menu = el("decide-menu");
    fillDecisionMenu(primaryDecision());
    show(menu, true);
    el("decide-more").setAttribute("aria-expanded", "true");
    const first = menu.querySelector("button");
    if (first) {
      first.focus();
    }
  }
  function closeDecisionMenu() {
    const menu = el("decide-menu");
    if (!menu || menu.hidden) {
      return false;
    }
    show(menu, false);
    el("decide-more").setAttribute("aria-expanded", "false");
    return true;
  }

  function runDecision(kind) {
    const id = state.documentId;
    if (!id || !canWrite) {
      return;
    }
    switch (kind) {
      case "accept":
        decideAccept([id], true);
        break;
      case "incorporate-accept":
        startRevision(true);
        break;
      case "incorporate":
        startRevision(false);
        break;
      case "return":
        show(el("return-form"), true);
        el("return-reason").focus();
        break;
      case "reopen":
        decideReopen([id]);
        break;
      case "archive":
        decideArchive([id], true);
        break;
      case "revert-accept":
        applyRevertsAndAccept();
        break;
      case "release":
        decideRelease(id);
        break;
      case "next":
        stepDocument(1);
        break;
      default:
        break;
    }
  }

  // After a decision on the open document: on to the next one that waits.
  function advance(fromId) {
    const next = waitingIds(fromId)[0];
    if (next) {
      navigate(next);
    } else if (state.documentId === fromId) {
      setRegion("review", "empty", t("allDone"));
    }
  }
  function stepDocument(direction) {
    const order = navigationOrder();
    if (!order.length) {
      return;
    }
    const index = order.findIndex((entry) => entry.id === state.documentId);
    const next = order[(index + direction + order.length) % order.length] || order[0];
    if (next && next.id !== state.documentId) {
      navigate(next.id);
    }
  }

  function statusWithAction(text, label, run) {
    status(text, 20_000);
    if (!label) {
      return;
    }
    const node = el("app-status");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", function () {
      node.textContent = "";
      run();
    });
    node.appendChild(button);
  }

  async function refreshAll() {
    await loadDocuments();
    if (state.documentId) {
      refreshReview();
    }
  }

  function decideAccept(ids, fromHead) {
    if (!client.accept || !ids.length) {
      return;
    }
    const openId = state.documentId;
    void write(
      () => client.accept(ids),
      () => {
        const grace = 60;
        lastDecision = { documentIds: ids, at: Date.now(), graceMs: grace * 1000 };
        statusWithAction(t("acceptedNote", { seconds: grace }), t("undo"), () => withdrawLast());
        ids.forEach((id) => selectedDocs.delete(id));
        void loadDocuments().then(() => {
          if (fromHead || ids.includes(openId)) {
            advance(openId);
          }
        });
      },
      (reason) => status(reason),
    );
  }

  // A mail draft: released for exactly this text; main checks, sends and confirms.
  function decideRelease(id) {
    void write(
      () =>
        client.release({
          documentId: id,
          revisionId: state.review.revisionId,
          sha256: state.review.currentRevision
            ? state.review.currentRevision.sha256
            : state.review.document.sha256,
        }),
      () => {
        lastDecision = { documentIds: [id], at: Date.now(), graceMs: 60_000 };
        statusWithAction(t("releasedNote", { seconds: 60 }), t("undo"), () => withdrawLast());
        void loadDocuments().then(() => advance(id));
      },
      (reason) => status(reason),
    );
  }

  function submitReturn() {
    const id = state.documentId;
    if (!id || !client.returnDocument) {
      return;
    }
    const reason = el("return-reason").value.trim();
    void write(
      () => client.returnDocument(id, reason),
      () => {
        el("return-reason").value = "";
        show(el("return-form"), false);
        lastDecision = { documentIds: [id], at: Date.now(), graceMs: 60_000 };
        statusWithAction(t("returnedNote", { seconds: 60 }), t("undo"), () => withdrawLast());
        void loadDocuments().then(() => advance(id));
      },
      (failure) => status(failure),
    );
  }

  // Ctrl+Z right after a decision: withdrawn before anybody was told.
  function withdrawLast() {
    const decision = lastDecision;
    if (!decision || !client.withdraw) {
      return false;
    }
    lastDecision = null;
    void write(
      async () => {
        for (const id of decision.documentIds) {
          await client.withdraw(id);
        }
      },
      () => {
        status(t("withdrawn"), 8000);
        const [first] = decision.documentIds;
        void loadDocuments().then(() => {
          if (first && decision.documentIds.length === 1) {
            navigate(first);
            refreshReview();
          }
        });
      },
      (reason) => status(/told/u.test(reason) ? t("tooLate") : reason),
    );
    return true;
  }
  function undoDecisionKey() {
    return Boolean(
      lastDecision &&
      lastDecision.at > lastRemarkChangeAt &&
      Date.now() - lastDecision.at < lastDecision.graceMs &&
      withdrawLast(),
    );
  }

  function decideReopen(ids) {
    if (!client.reopen) {
      return;
    }
    void write(
      () => client.reopen(ids),
      () => {
        status(t("reopened"), 8000);
        ids.forEach((id) => selectedDocs.delete(id));
        void refreshAll();
      },
      (reason) => status(reason),
    );
  }

  function decideArchive(ids, fromHead) {
    if (!client.archive) {
      return;
    }
    const openId = state.documentId;
    void write(
      () => client.archive(ids),
      () => {
        ids.forEach((id) => selectedDocs.delete(id));
        archive.rows = null;
        statusWithAction(
          t("archived", { count: ids.length }),
          ids.length === 1 ? t("decideRestore") : "",
          () => decideRestore(ids[0]),
        );
        void loadDocuments().then(() => {
          if (fromHead || ids.includes(openId)) {
            advance(openId);
          }
        });
      },
      (reason) => status(reason),
    );
  }

  function decideRestore(id) {
    if (!client.restore) {
      return;
    }
    void write(
      () => client.restore(id),
      () => {
        status(t("restored"), 8000);
        archive.rows = null;
        if (archive.open) {
          void loadArchive();
        }
        void loadDocuments().then(() => navigate(id));
      },
      (reason) => status(reason),
    );
  }

  function runBulk(kind) {
    const ids = Array.from(selectedDocs);
    if (kind === "clear") {
      selectedDocs.clear();
      renderDocumentList();
      return;
    }
    if (!ids.length) {
      return;
    }
    if (kind === "accept") {
      decideAccept(ids, false);
    } else if (kind === "archive") {
      decideArchive(ids, false);
    } else if (kind === "reopen") {
      decideReopen(ids);
    }
  }

  // ---- What changed: shown first when an agent delivered a new version ----

  async function loadChanges(review) {
    changeView = null;
    renderChanges();
    const docState = review && review.status;
    if (!client.changes || !docState || docState.state !== "revised") {
      return;
    }
    const documentId = review.document.id;
    try {
      const result = await client.changes(documentId);
      if (
        !active() ||
        !state.review ||
        state.review.document.id !== documentId ||
        result.revisionId !== state.review.revisionId ||
        !result.blocks
      ) {
        return;
      }
      const count = result.blocks.filter((block) => block.kind === "change").length;
      if (!count) {
        return;
      }
      changeView = {
        revisionId: result.revisionId,
        blocks: result.blocks,
        count,
        mode: "changes",
        reverted: new Set(),
        kept: new Set(),
      };
      renderChanges();
      renderDecision();
    } catch {
      // The clean text stays available; the comparison is a convenience.
    }
  }

  function renderChanges() {
    const bar = slot("changes-bar");
    const pane = el("changes");
    if (!bar || !pane) {
      return;
    }
    const showing = Boolean(changeView);
    show(bar, showing);
    const comparing = showing && changeView.mode === "changes";
    show(pane, comparing);
    root.querySelector(".editor").dataset.comparing = comparing ? "true" : "false";
    if (!showing) {
      pane.replaceChildren();
      return;
    }
    slot("changes-summary").textContent = t("changesSummary", { count: changeView.count });
    each(bar.querySelectorAll("[data-changes]"), function (button) {
      button.textContent = t(button.dataset.changes === "changes" ? "changesShow" : "changesClean");
      button.setAttribute(
        "aria-pressed",
        button.dataset.changes === changeView.mode ? "true" : "false",
      );
    });
    if (!comparing) {
      return;
    }
    pane.replaceChildren();
    for (const block of changeView.blocks) {
      if (block.kind === "same") {
        const same = document.createElement("div");
        same.className = "same";
        same.textContent = block.lines.join("\n");
        pane.appendChild(same);
        continue;
      }
      const change = document.createElement("div");
      change.className = "change";
      change.dataset.index = String(block.index);
      change.dataset.reverted = changeView.reverted.has(block.index) ? "true" : "false";
      if (block.removed.length) {
        const removed = document.createElement("del");
        removed.textContent = block.removed.join("\n");
        change.appendChild(removed);
      }
      if (block.added.length) {
        const added = document.createElement("ins");
        added.textContent = block.added.join("\n");
        change.appendChild(added);
      }
      const actions = document.createElement("div");
      actions.className = "change-actions";
      const reverted = changeView.reverted.has(block.index);
      if (reverted) {
        const note = document.createElement("span");
        note.className = "action-note";
        note.textContent = t("changeReverted");
        actions.appendChild(note);
      }
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.textContent = reverted ? t("changeKeep") : t("changeRevert");
      toggle.disabled = !canWrite;
      toggle.addEventListener("click", function () {
        if (changeView.reverted.has(block.index)) {
          changeView.reverted.delete(block.index);
        } else {
          changeView.reverted.add(block.index);
        }
        renderChanges();
        renderDecision();
      });
      actions.appendChild(toggle);
      change.appendChild(actions);
      pane.appendChild(change);
    }
  }

  function applyRevertsAndAccept() {
    const view = changeView;
    const id = state.documentId;
    if (!view || !view.reverted.size || !client.revertChanges) {
      return;
    }
    void write(
      async () => {
        // The accept is bound to the revision the take-back produced: a version that
        // arrived in between is never accepted unseen.
        const reverted = await client.revertChanges({
          documentId: id,
          revisionId: view.revisionId,
          indexes: Array.from(view.reverted),
        });
        await client.accept(
          [id],
          reverted && reverted.status ? reverted.status.revisionId : undefined,
        );
      },
      () => {
        lastDecision = { documentIds: [id], at: Date.now(), graceMs: 60_000 };
        statusWithAction(t("acceptedNote", { seconds: 60 }), t("undo"), () => withdrawLast());
        changeView = null;
        void loadDocuments().then(() => advance(id));
      },
      (reason) => status(reason),
    );
  }

  function decisionKeys(event) {
    if (event.defaultPrevented) {
      return;
    }
    const target = event.composedPath ? event.composedPath()[0] : event.target;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key === "Enter" && state.review && canWrite) {
      if (target && target.id === "return-reason") {
        return;
      }
      if (isTypingTarget(target) && target.id !== "decide-primary") {
        return;
      }
      event.preventDefault();
      const button = el("decide-primary");
      if (!button.disabled) {
        runDecision(button.dataset.kind);
      }
      return;
    }
    if (mod || event.altKey || isTypingTarget(target)) {
      return;
    }
    if (event.key === "j" || event.key === "J") {
      event.preventDefault();
      stepDocument(1);
    } else if (event.key === "k" || event.key === "K") {
      event.preventDefault();
      stepDocument(-1);
    }
  }

  // Mobile: the list folds away above an open document; a tap brings it back.
  function syncDocsToggle() {
    const pane = root.querySelector(".pane-docs");
    const toggle = el("docs-toggle");
    if (!pane || !toggle) {
      return;
    }
    const collapsed = pane.dataset.collapsed === "true";
    const waitingCount = sectionRows().waiting.length;
    toggle.textContent =
      (collapsed ? "\u25b8 " : "\u25be ") + t("sectionWaiting") + " (" + waitingCount + ")";
    toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }
  function setDocsCollapsed(collapsed) {
    const pane = root.querySelector(".pane-docs");
    if (pane) {
      pane.dataset.collapsed = collapsed ? "true" : "false";
      syncDocsToggle();
    }
  }
  // Swipe left/right on the document for the next/previous one.
  function bindSwipe(node) {
    let start = null;
    on(node, "touchstart", function (event) {
      const touch = event.touches && event.touches[0];
      // The outer edges belong to the system's back gesture.
      start =
        touch &&
        event.touches.length === 1 &&
        touch.clientX > 24 &&
        touch.clientX < window.innerWidth - 24
          ? { x: touch.clientX, y: touch.clientY, at: Date.now() }
          : null;
    });
    on(node, "touchcancel", function () {
      start = null;
    });
    on(node, "touchend", function (event) {
      const touch = event.changedTouches && event.changedTouches[0];
      if (!start || !touch) {
        return;
      }
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      const quick = Date.now() - start.at < 600;
      start = null;
      const text = window.getSelection && String(window.getSelection() || "");
      // Selecting text, panning an enlarged page or an unsaved remark never changes the document.
      const busy =
        text ||
        selection ||
        state.editingId ||
        el("remark").value.trim() ||
        node.classList.contains("zoomed");
      if (quick && !busy && Math.abs(dx) > 90 && Math.abs(dy) < 40) {
        stepDocument(dx < 0 ? 1 : -1);
      }
    });
  }

  function bindDecisionHandlers() {
    on(el("docs-toggle"), "click", function () {
      setDocsCollapsed(root.querySelector(".pane-docs").dataset.collapsed !== "true");
    });
    bindSwipe(el("doc"));
    bindSwipe(el("pages"));
    bindSwipe(el("changes"));
    on(el("decide-primary"), "click", function () {
      runDecision(el("decide-primary").dataset.kind);
    });
    on(el("decide-more"), "click", function () {
      if (!closeDecisionMenu()) {
        openDecisionMenu();
      }
    });
    on(el("decide-menu"), "keydown", function (event) {
      const items = Array.from(el("decide-menu").querySelectorAll("button"));
      const index = items.indexOf(event.target);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next =
          items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
        if (next) {
          next.focus();
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeDecisionMenu();
        el("decide-more").focus();
      }
    });
    on(root, "click", function (event) {
      const path = event.composedPath ? event.composedPath() : [];
      if (!path.includes(el("decide-menu")) && !path.includes(el("decide-more"))) {
        closeDecisionMenu();
      }
    });
    on(el("return-form"), "submit", function (event) {
      event.preventDefault();
      submitReturn();
    });
    on(el("return-reason"), "keydown", function (event) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        show(el("return-form"), false);
      }
    });
    each(root.querySelectorAll("[data-bulk]"), function (button) {
      on(button, "click", () => runBulk(button.dataset.bulk));
    });
    each(root.querySelectorAll("[data-changes]"), function (button) {
      on(button, "click", function () {
        if (changeView) {
          changeView.mode = button.dataset.changes;
          renderChanges();
        }
      });
    });
    on(root, "keydown", decisionKeys);
  }

  function select(documentId) {
    const id = documentId || null;
    if (!active() || state.documentId === id) {
      return;
    }
    generation++;
    stopWaiting();
    stopPrePoll();
    state.preannotation = null;
    revising = "";
    writing = false;
    stopSpeech();
    state.documentId = id;
    state.review = null;
    state.view = "pages";
    disposePages();
    el("pages").replaceChildren();
    state.verdictChoice = null;
    state.editingId = null;
    dropSelection();
    changeView = null;
    zoomPages(false);
    if (touching) {
      (root.querySelector(".openreview") || root).scrollTop = 0;
    }
    renderChanges();
    setDocsCollapsed(Boolean(id));
    closeDecisionMenu();
    show(el("return-form"), false);
    show(slot("decide"), false);
    show(slot("doc-context"), false);
    slot("document-state").hidden = true;
    slot("document-state-why").textContent = "";
    slot("feedback-line").textContent = "";
    resetHistory();
    closeInfo();
    for (const field of ["remark", "replacement", "verdict-note"]) {
      el(field).value = "";
    }
    el("verdict-ack").checked = false;
    el("ingest-submit").textContent = "Ingest";
    el("annotate").textContent = "Add remark";
    el("writeback").textContent = "Write back revision";
    el("revision-history").open = false;
    el("annotations").replaceChildren();
    el("doc").replaceChildren();
    if (!state.statusHoldUntil || Date.now() > state.statusHoldUntil) {
      el("app-status").textContent = "";
    }
    slot("remarks-count").textContent = "";
    slot("verdict-error").textContent = "";
    markSelectedDocument();
    updateControls();
    if (id) {
      void loadReview(id);
    } else {
      ++reviewRequest;
      setRegion("review", "empty");
      setRegion("verdict", "empty");
      setRegion("remarks", "empty", "Select a document to review its remarks.");
    }
  }

  // A refresh after a write keeps the page in place; remarks saved while it
  // loaded (speech) are kept, since remarks are never removed.
  async function loadReview(id, after, refresh, background = false) {
    if (!active()) {
      return;
    }
    loadingReview = true;
    const version = writeVersion;
    const request = ++reviewRequest;
    const previous = refresh && state.review ? state.review.annotations || [] : [];
    if (!refresh) {
      state.review = null;
      dropSelection();
      updateControls();
      for (const name of ["review", "remarks", "verdict"]) {
        setRegion(name, "loading");
      }
    }
    try {
      const review = await client.review(id);
      if (!active() || reviewRequest !== request) {
        return;
      }
      if (
        background &&
        (document.hidden ||
          writing ||
          version !== writeVersion ||
          state.editingId ||
          live.mode !== "manual" ||
          live.open.size ||
          live.blocked.size)
      ) {
        return;
      }
      const changedRevision = state.review && state.review.revisionId !== review.revisionId;
      if (
        background &&
        changedRevision &&
        (currentPassage() ||
          state.verdictChoice ||
          changeView?.reverted.size ||
          ["remark", "replacement", "verdict-note", "return-reason"].some(
            (field) => el(field).value,
          ))
      ) {
        return;
      }
      const fresh = new Map((review.annotations || []).map((entry) => [entry.id, entry]));
      for (const entry of changedRevision ? [] : previous) {
        const known = fresh.get(entry.id);
        // The server leaves deleted remarks out; a locally deleted one stays deleted.
        if (!known && entry.deletedAt) {
          fresh.set(entry.id, entry);
          continue;
        }
        if (
          !background &&
          (!known || (entry.history || []).length > (known.history || []).length)
        ) {
          fresh.set(entry.id, entry);
        }
      }
      review.annotations = [...fresh.values()];
      if (JSON.stringify(previous) !== JSON.stringify(review.annotations)) {
        el("verdict-ack").checked = false;
      }
      if (background && JSON.stringify(review) === JSON.stringify(state.review)) {
        return;
      }
      if (background) {
        for (const selectedId of state.selected) {
          if (!fresh.has(selectedId) || !isShown(fresh.get(selectedId))) {
            state.selected.delete(selectedId);
          }
        }
      }
      // A refresh after another remark's write keeps an open edit and its unsaved text.
      if (
        !refresh ||
        !fresh.has(state.editingId) ||
        fresh.get(state.editingId).resolution === "done"
      ) {
        state.editingId = null;
      }
      if (changedRevision) {
        // A new revision moves every anchor: old undo steps no longer apply.
        resetHistory();
        dropSelection();
        stopSpeech();
        stopWaiting();
        state.verdictChoice = null;
        el("verdict-ack").checked = false;
        status("New revision loaded. Review the diff before continuing.");
        el("revision-history").open = true;
        if (!background) {
          void loadDocuments();
        }
      }
      state.review = review;
      renderReview(background);
      setRegion("review", "ready");
      setRegion("verdict", "ready");
      if (after) {
        after();
      }
      void loadPreannotation(true);
    } catch (error) {
      if (!background && active() && reviewRequest === request) {
        setReviewFailure(errorMessage(error));
      }
    } finally {
      if (reviewRequest === request) {
        loadingReview = false;
      }
    }
  }

  function refreshReview(after) {
    if (state.documentId) {
      void loadReview(state.documentId, after, true);
    }
  }

  function renderReview(background = false) {
    const review = state.review;
    const entry = review.document || {};

    const listed = currentRow();
    const title = review.title || (listed && listed.title) || entry.name || "Untitled document";
    slot("document-name").textContent = title;
    slot("document-file").textContent =
      entry.name && entry.name !== title ? entry.name + " \u00b7 " : "";
    slot("document-format").textContent = formatLabel(entry.format);
    const revision = slot("document-revision");
    revision.textContent = shortId(review.revisionId);
    revision.title = "Current revision: " + (review.revisionId || "none");
    if (!background) {
      slot("annotate-error").textContent = "";
      slot("writeback-error").textContent = "";
      slot("selection").hidden = true;
    }
    renderDocText(background);
    renderRemarks();
    renderVerdict();
    renderRevisionNote(review);
    renderDecision();
    if (!changeView || changeView.revisionId !== review.revisionId) {
      void loadChanges(review);
    }
    updateControls();
  }

  // Redrawing replaces the text nodes; on touch that would end the selection under the handles.
  function renderDocText(preserve = false) {
    const held = touching || preserve ? docSelection() : null;
    dismissing = false;
    drawDocText();
    if (held) {
      selectPassage(held);
    }
  }

  function selectPassage(anchor) {
    const container = el("pages").hidden ? el("doc") : el("pages");
    const spans = [...container.querySelectorAll("[data-start]")];
    const boundary = (offset, end) => {
      const span = spans.find((node) =>
        end
          ? offset > Number(node.dataset.start) && offset <= Number(node.dataset.end)
          : offset >= Number(node.dataset.start) && offset < Number(node.dataset.end),
      );
      if (spans.length && !span) {
        return null;
      }
      let rest = span ? offset - Number(span.dataset.start) : offset;
      const walker = document.createTreeWalker(span || container, 4);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (rest < node.length || (end && rest === node.length)) {
          return [node, rest];
        }
        rest -= node.length;
      }
      return null;
    };
    const from = boundary(anchor.start, false);
    const to = boundary(anchor.end, true);
    if (from && to) {
      window.getSelection()?.setBaseAndExtent(...from, ...to);
    }
  }

  function zoomPages(zoomed) {
    const pages = el("pages");
    const top = pages.scrollHeight ? pages.scrollTop / pages.scrollHeight : 0;
    pages.classList.toggle("zoomed", zoomed);
    el("pdf-zoom").setAttribute("aria-pressed", zoomed ? "true" : "false");
    pages.scrollTop = top * pages.scrollHeight;
  }

  function drawDocText() {
    const review = state.review;
    const host = el("doc");
    const scrollTop = host.scrollTop;
    host.textContent = "";
    const text = typeof review.text === "string" ? review.text : "";
    const noText = slot("no-text");
    const pdf = review.document && review.document.format === "pdf";
    const rich = Boolean(review.preview?.length);
    const preview = rich && state.view === "pages";
    show(slot("view-switch"), (pdf || rich) && !review.previewError);
    root.querySelector('[data-view="pages"]').textContent = pdf ? "Pages" : "Preview";
    host.classList.toggle("rich", preview);
    const warning = slot("preview-error");
    warning.textContent = pdf ? "" : review.previewError || "";
    show(warning, Boolean(warning.textContent));
    each(root.querySelectorAll("[data-view]"), function (button) {
      button.setAttribute("aria-pressed", button.dataset.view === state.view ? "true" : "false");
    });
    const textView = root.querySelector('[data-view="text"]');
    textView.textContent = review.document.format === "markdown" ? "Source" : "Text";
    textView.disabled = !text;
    textView.title = text ? "" : "This PDF has no selectable text (scanned pages).";
    show(el("pages"), pdf && state.view === "pages");
    show(el("pdf-zoom"), pdf && state.view === "pages" && !review.previewError);
    if (pdf && state.view === "pages") {
      show(host, false);
      show(noText, false);
      renderPages();
      return;
    }
    if (!preview && text.length === 0) {
      show(host, false);
      show(noText, true);
      return;
    }
    show(host, true);
    show(noText, false);
    if (preview) {
      for (const node of review.preview) {
        host.appendChild(renderNode(node));
      }
    } else {
      host.appendChild(buildTextNodes(text, review.annotations || []));
    }
    host.scrollTop = scrollTop;
    decorateLive();
  }

  function renderNode(node) {
    if (node.start !== undefined) {
      const span = document.createElement("span");
      span.dataset.start = node.start;
      span.dataset.end = node.end;
      const text = state.review.text;
      span.appendChild(
        buildTextNodes(text, state.review.annotations || [], node.start, node.end, node.value),
      );
      return span;
    }
    if (node.tag === "page-break") {
      const separator = document.createElement("span");
      separator.className = "page-break";
      separator.setAttribute("role", "separator");
      separator.setAttribute("aria-label", "Page break");
      return separator;
    }
    const element = document.createElement(node.tag);
    if (node.tag === "ol" && node.listStart !== undefined) {
      element.start = node.listStart;
    } else if (node.tag === "img") {
      element.src = node.src;
      element.alt = node.alt;
    } else if (node.tag === "a") {
      element.href = node.href;
      element.rel = "noopener noreferrer nofollow";
      element.target = "_blank";
    }
    for (const child of node.children || []) {
      element.appendChild(renderNode(child));
    }
    return element;
  }

  function renderLayer(figure, spans) {
    if (!spans?.length) {
      return;
    }
    const layer = document.createElement("div");
    layer.className = "pdf-layer";
    const context = window.OffscreenCanvas
      ? new window.OffscreenCanvas(1, 1).getContext("2d")
      : null;
    for (const item of spans) {
      const span = renderNode(item);
      let stretch = 1;
      if (context) {
        context.font = "100px " + item.family;
        const measured = context.measureText(span.textContent).width;
        if (measured) {
          stretch = (item.width * 100) / (item.size * measured);
        }
      }
      Object.assign(span.style, {
        left: item.left * 100 + "%",
        top: item.top * 100 + "%",
        fontSize: item.size * 100 + "cqw",
        fontFamily: item.family,
        transform: "rotate(" + item.angle + "rad) scaleX(" + stretch + ")",
      });
      layer.appendChild(span);
    }
    figure.appendChild(layer);
  }

  // Builds the page boxes once per document (select() clears them); a refresh only
  // redraws the remark marks.
  function renderPages() {
    const host = el("pages");
    const review = state.review;
    if (!pdfPages) {
      pdfPages = {
        documentId: state.documentId,
        width: 0,
        figures: [],
        urls: [],
        queue: new Set(),
        loading: 0,
        observer: null,
      };
      const sizes = Array.isArray(review.pages) ? review.pages : [];
      if (review.previewError || sizes.length === 0) {
        const note = document.createElement("p");
        note.className = "region-note";
        note.textContent = review.previewError
          ? "This PDF's pages can't be shown: " +
            review.previewError +
            ". Remarks and the review record stay available."
          : "This PDF has no pages to show.";
        host.appendChild(note);
        return;
      }
      const view = pdfPages;
      view.observer = new window.IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            const page = Number(entry.target.dataset.page);
            if (entry.isIntersecting && !entry.target.dataset.state) {
              view.queue.add(page);
            } else {
              view.queue.delete(page);
            }
          });
          pumpPages(view);
        },
        { root: host, rootMargin: "100% 0px" },
      );
      sizes.forEach(function (size, index) {
        const figure = document.createElement("figure");
        figure.className = "pdf-page";
        figure.dataset.page = String(index + 1);
        // The box keeps the page's shape before its image arrives, so nothing shifts.
        figure.style.aspectRatio = size.width + " / " + size.height;
        const note = document.createElement("figcaption");
        note.className = "pdf-page-note";
        note.textContent = "Page " + (index + 1);
        figure.appendChild(note);
        host.appendChild(figure);
        view.figures.push(figure);
        view.observer.observe(figure);
      });
    }
    drawPageMarks();
    decorateLive();
  }

  // Two pages render at a time; a page scrolled away before its turn waits until it returns.
  function pumpPages(view) {
    for (const page of view.queue) {
      if (view.loading >= 2) {
        return;
      }
      view.queue.delete(page);
      void loadPage(view, page);
    }
  }

  async function loadPage(view, page) {
    const figure = view.figures[page - 1];
    const note = figure.querySelector(".pdf-page-note");
    figure.dataset.state = "loading";
    note.textContent = "Loading page " + page + "…";
    view.loading += 1;
    // One width per document, measured once a page is on screen, keeps page requests
    // alike; the images scale with the pane.
    view.width ||= Math.min(
      1600,
      Math.ceil(
        ((figure.clientWidth || 800) * (window.devicePixelRatio || 1) * (touching ? 2 : 1)) / 200,
      ) * 200,
    );
    try {
      const result = await client.page({ documentId: view.documentId, page, width: view.width });
      if (pdfPages !== view || !active()) {
        return;
      }
      const bytes = Uint8Array.from(window.atob(result.data), (char) => char.charCodeAt(0));
      const url = window.URL.createObjectURL(new window.Blob([bytes], { type: result.mimeType }));
      view.urls.push(url);
      const image = document.createElement("img");
      image.alt = "Page " + page + " of " + view.figures.length;
      image.draggable = false;
      image.src = url;
      figure.prepend(image);
      renderLayer(figure, result.spans);
      figure.dataset.state = "ready";
      if (live.target || live.captions.size) {
        decorateLive();
      }
      view.observer.unobserve(figure);
    } catch (error) {
      if (pdfPages !== view || !active()) {
        return;
      }
      figure.dataset.state = "error";
      note.textContent = "Page " + page + " couldn't be shown: " + errorMessage(error);
      const retry = document.createElement("button");
      retry.type = "button";
      retry.dataset.pageRetry = "";
      retry.textContent = "Retry";
      retry.addEventListener("click", function () {
        delete figure.dataset.state;
        view.queue.add(page);
        pumpPages(view);
      });
      note.appendChild(retry);
    } finally {
      view.loading -= 1;
      if (pdfPages === view && active()) {
        pumpPages(view);
      }
    }
  }

  function disposePages() {
    if (!pdfPages) {
      return;
    }
    pdfPages.observer?.disconnect();
    pdfPages.urls.forEach((url) => window.URL.revokeObjectURL(url));
    pdfPages = null;
  }

  // Where a page rectangle sits on its rendered page, in percent of the page box. Page
  // rectangles are user space from the bottom left and the page shows its visible box from
  // that box's origin. A rotated page, or one whose box origin is unknown, gets no mark;
  // its remark names the page instead.
  function pagePlacement(anchor) {
    const pages = (state.review && state.review.pages) || [];
    const size = anchor && anchor.kind === "pdf-rect" ? pages[anchor.page - 1] : null;
    if (!size || size.rotation || typeof size.x !== "number" || typeof size.y !== "number") {
      return null;
    }
    const { x, y, width, height } = anchor.rect;
    return {
      left: ((x - size.x) / size.width) * 100 + "%",
      top: ((size.y + size.height - y - height) / size.height) * 100 + "%",
      width: (width / size.width) * 100 + "%",
      height: (height / size.height) * 100 + "%",
    };
  }

  function drawPageMarks() {
    each(el("pages").querySelectorAll(".pdf-layer [data-start]"), (span) => {
      span.replaceChildren(
        buildTextNodes(
          state.review.text,
          state.review.annotations || [],
          Number(span.dataset.start),
          Number(span.dataset.end),
        ),
      );
    });
    each(el("pages").querySelectorAll("mark.pdf-rect"), (mark) => mark.remove());
    (state.review.annotations || []).filter(isShown).forEach(function (annotation) {
      const placement = pagePlacement(annotation.anchor);
      const figure = placement && pdfPages.figures[annotation.anchor.page - 1];
      if (!figure) {
        return;
      }
      const mark = document.createElement("mark");
      mark.className = "mark mark-" + annotation.tool + " pdf-rect";
      dressMark(mark, annotation);
      Object.assign(mark.style, placement);
      figure.appendChild(mark);
    });
  }

  function buildTextNodes(
    text,
    annotations,
    from = 0,
    to = text.length,
    value = text.slice(from, to),
  ) {
    const ranges = [];
    annotations.forEach(function (annotation) {
      if (annotation.revisionId !== state.review.revisionId || !isShown(annotation)) {
        return;
      }
      const range = spanOf(annotation.anchor);
      if (!range || typeof range.start !== "number" || typeof range.end !== "number") {
        return;
      }
      const start = Math.max(from, range.start);
      const end = Math.min(to, range.end);
      if (end <= start) {
        return;
      }
      ranges.push({ start, end, annotation });
    });
    ranges.sort(function (left, right) {
      return left.start - right.start || right.end - left.end;
    });
    const fragment = document.createDocumentFragment();
    const display =
      value.length === to - from ||
      ranges.every((entry) => entry.start === from && entry.end === to)
        ? value
        : text.slice(from, to);
    const activeRanges = new Set();
    let next = 0;
    for (let cursor = from; cursor < to;) {
      while (next < ranges.length && ranges[next].start === cursor) {
        activeRanges.add(ranges[next++]);
      }
      let end = ranges[next]?.start ?? to;
      let parent = fragment;
      for (const entry of activeRanges) {
        if (entry.end <= cursor) {
          activeRanges.delete(entry);
          continue;
        }
        end = Math.min(end, entry.end);
        const mark = document.createElement("mark");
        mark.className = "mark mark-" + entry.annotation.tool;
        dressMark(mark, entry.annotation);
        parent.appendChild(mark);
        parent = mark;
      }
      const part =
        cursor === from && end === to ? display : display.slice(cursor - from, end - from);
      parent.appendChild(document.createTextNode(part));
      cursor = end;
    }
    return fragment;
  }

  function dressMark(mark, annotation) {
    mark.dataset.annotationId = annotation.id;
    mark.title = markTitle(annotation);
    if (annotation.color) {
      mark.dataset.color = annotation.color;
      if (annotation.color.startsWith("#")) {
        mark.style.setProperty("--mark-color", annotation.color);
      }
    }
    if (state.selected.has(annotation.id)) {
      mark.classList.add("is-selected");
    }
  }

  function markTitle(annotation) {
    const origin = annotation.origin === "agent" ? "Agent" : "Human";
    const remark = annotation.body ? ": " + annotation.body : "";
    return toolLabel(annotation.tool) + " (" + origin + ")" + remark;
  }

  // An open edit form survives updates: its card is moved, not rebuilt.
  function renderRemarks() {
    const all = state.review.annotations || [];
    // Deleted and rejected remarks leave the list; accepted ones wait in their own list.
    const annotations = all.filter(
      (entry) =>
        isShown(entry) ||
        (!entry.deletedAt && entry.resolution === "done" && entry.triage !== "rejected"),
    );
    const queued = all.filter(isQueued);
    const host = el("annotations");
    const editing = state.editingId ? findCard(state.editingId) : null;
    host.textContent = "";
    const open = annotations.filter(isOpen).length;
    slot("remarks-count").textContent = annotations.length
      ? annotations.length +
        (annotations.length === 1 ? " remark" : " remarks") +
        " \u00b7 " +
        open +
        " open"
      : "";
    annotations.forEach(function (annotation) {
      host.appendChild(
        editing && annotation.id === state.editingId ? editing : buildRemarkCard(annotation),
      );
    });
    const queuedHost = el("queued-list");
    queuedHost.textContent = "";
    queued.forEach((annotation) => queuedHost.appendChild(buildQueuedCard(annotation)));
    const queuedBox = el("queued");
    queuedBox.hidden = queued.length === 0;
    // The reason must be seen: open the list once per version when something in it was skipped.
    const revisionId = state.review.revisionId;
    if (queuedBox.dataset.shown !== revisionId && queued.some((entry) => blockingSkip(entry.id))) {
      queuedBox.open = true;
      queuedBox.dataset.shown = revisionId;
    }
    slot("queued-summary").textContent = t("queued", { count: queued.length });
    setRegion(
      "remarks",
      annotations.length || queued.length ? "ready" : "empty",
      "No remarks yet. Select text in the document and add one.",
    );
    syncSelection();
    updateEmptyMarks();
    decorateLive();
    // The first saved remark enables "Einarbeiten" at once, with no reload.
    updateRevisionControls();
  }

  function buildRemarkCard(annotation) {
    const card = document.createElement("li");
    card.className = "remark";
    card.dataset.annotationId = annotation.id;
    card.tabIndex = -1;
    card.dataset.selected = state.selected.has(annotation.id) ? "true" : "false";
    card.addEventListener("click", function (event) {
      if (event.target.closest("button, textarea, input, a, form")) {
        return;
      }
      pickMarks([annotation.id], event.shiftKey || event.ctrlKey || event.metaKey);
    });

    const head = document.createElement("div");
    head.className = "remark-head";
    const origin = document.createElement("span");
    origin.className = "origin origin-" + annotation.origin;
    origin.textContent = annotation.origin === "agent" ? "Agent" : "Human";
    origin.title = "Added by " + (annotation.author || annotation.origin);
    const tool = document.createElement("span");
    tool.className = "remark-tool";
    tool.textContent = isGeneral(annotation) ? "General note" : toolLabel(annotation.tool);
    const time = document.createElement("time");
    time.className = "remark-time";
    time.textContent = shortDate(annotation.createdAt);
    time.dateTime = annotation.createdAt || "";
    time.title = annotation.createdAt || "";
    head.appendChild(origin);
    head.appendChild(tool);
    if (isSpoken(annotation)) {
      const spoken = document.createElement("span");
      spoken.className = "remark-spoken";
      spoken.textContent = "Spoken";
      head.appendChild(spoken);
    }
    head.appendChild(time);
    card.appendChild(head);

    const quote = annotation.anchor && annotation.anchor.quote;
    if (typeof quote === "string" && quote.trim()) {
      const line = document.createElement("p");
      line.className = "remark-quote";
      line.textContent = "\u201c" + clip(quote.replace(/\s+/gu, " ").trim(), 140) + "\u201d";
      line.title = quote;
      // A repeated passage names which occurrence the remark belongs to.
      const occurrence =
        annotation.revisionId === state.review.revisionId &&
        occurrenceOf(quote, spanOf(annotation.anchor));
      if (occurrence) {
        line.textContent += " (" + occurrence.index + " of " + occurrence.count + ")";
      }
      card.appendChild(line);
    }
    if (annotation.anchor && annotation.anchor.kind === "pdf-rect") {
      const line = document.createElement("p");
      line.className = "remark-quote";
      line.textContent =
        "Area on page " +
        annotation.anchor.page +
        (pagePlacement(annotation.anchor) ? "" : " (can't be drawn on the page view)");
      card.appendChild(line);
    }

    const body = document.createElement("p");
    body.className = "remark-body";
    body.textContent =
      annotation.body || (isSpoken(annotation) ? "Nothing said yet." : "(no remark)");
    card.appendChild(body);

    const interim = document.createElement("p");
    interim.className = "remark-interim";
    interim.hidden = true;
    card.appendChild(interim);

    if (annotation.proposal && typeof annotation.proposal.replacement === "string") {
      const proposal = document.createElement("p");
      proposal.className = "remark-proposal";
      const label = document.createElement("b");
      label.textContent = "Proposal: ";
      proposal.appendChild(label);
      proposal.appendChild(document.createTextNode(annotation.proposal.replacement));
      proposal.title = "Replacement text for write-back";
      card.appendChild(proposal);
    }

    const result = document.createElement("p");
    result.className = "action-note";
    const skipped = state.review.currentRevision?.skipped?.find(
      (entry) => entry.annotationId === annotation.id,
    );
    const noChangeReason = annotation.noChange
      ? (annotation.history || []).findLast((entry) => entry.action === "resolved")?.note
      : "";
    result.textContent = [
      annotation.revisionId,
      annotation.resolution === "done"
        ? annotation.noChange
          ? "No change requested"
          : "Applied"
        : annotation.triage,
      noChangeReason
        ? "Reason: " + noChangeReason
        : !annotation.noChange && skipped && "Skipped: " + skipped.reason,
    ]
      .filter(Boolean)
      .join(" · ");
    card.appendChild(result);
    if (annotation.resolution === "done") {
      return card;
    }
    card.appendChild(buildTriageRow(annotation));

    const form = buildEditForm(annotation);
    form.hidden = true;
    card.appendChild(form);

    const error = document.createElement("p");
    error.className = "field-error";
    error.setAttribute("aria-live", "assertive");
    card.appendChild(error);

    return card;
  }

  // One click each: accept moves the remark to the queue, reject and delete remove the mark.
  function buildTriageRow(annotation) {
    const group = document.createElement("div");
    group.className = "triage";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Triage");
    const actions = [
      ["accepted", "check", t("accept"), t("acceptTip"), () => acceptRemarks([annotation.id])],
      ["rejected", "x", t("reject"), t("rejectTip"), () => rejectRemarks([annotation.id])],
      ["edited", "pencil", t("edit"), "Edit the remark text", () => openEditForm(annotation.id)],
      ["deleted", "trash", t("deleteOne"), t("deleteOneTip"), () => deleteRemarks([annotation.id])],
    ];
    for (const [target, iconName, label, tip, run] of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.triage = target;
      button.setAttribute("aria-pressed", "false");
      button.innerHTML = ICONS[iconName] + "<span>" + label + "</span>";
      button.title = tip;
      button.addEventListener("click", run);
      group.appendChild(button);
    }
    return group;
  }

  // A change request the agent did not implement; it stays open and blocks acceptance.
  function blockingSkip(annotationId) {
    return state.review.currentRevision?.skipped?.find(
      (entry) => entry.annotationId === annotationId && !entry.noChange,
    );
  }

  function buildQueuedCard(annotation) {
    const card = document.createElement("li");
    card.className = "remark remark-queued";
    card.dataset.annotationId = annotation.id;
    const quote = annotation.anchor && annotation.anchor.quote;
    if (typeof quote === "string" && quote.trim()) {
      const line = document.createElement("p");
      line.className = "remark-quote";
      line.textContent = "\u201c" + clip(quote.replace(/\s+/gu, " ").trim(), 100) + "\u201d";
      card.appendChild(line);
    }
    const body = document.createElement("p");
    body.className = "remark-body";
    body.textContent = annotation.body || toolLabel(annotation.tool);
    card.appendChild(body);
    const skipped = blockingSkip(annotation.id);
    if (skipped) {
      const why = document.createElement("p");
      why.className = "action-note";
      why.textContent = "Skipped: " + skipped.reason;
      card.appendChild(why);
    }
    const row = document.createElement("div");
    row.className = "triage";
    const back = document.createElement("button");
    back.type = "button";
    back.dataset.triage = "unqueue";
    back.innerHTML = ICONS.back + "<span>" + t("unqueue") + "</span>";
    back.title = t("unqueueTip");
    back.addEventListener("click", () =>
      perform([{ annotationId: annotation.id, patch: { queued: false } }], t("actionUnqueue")),
    );
    const remove = document.createElement("button");
    remove.type = "button";
    remove.dataset.triage = "deleted";
    remove.innerHTML = ICONS.trash + "<span>" + t("deleteOne") + "</span>";
    remove.title = t("deleteOneTip");
    remove.addEventListener("click", () => deleteRemarks([annotation.id]));
    row.appendChild(back);
    row.appendChild(remove);
    card.appendChild(row);
    return card;
  }

  // The edit carries the text it started from, so speech saved meanwhile is kept after it.
  function buildEditForm(annotation) {
    const form = document.createElement("form");
    form.className = "edit-form";
    const textarea = document.createElement("textarea");
    textarea.setAttribute("aria-label", "Edit remark");
    const base = annotation.body || "";
    textarea.value = base;
    const row = document.createElement("div");
    row.className = "row";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", function () {
      closeEditForm(annotation.id);
    });
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "Save";
    row.appendChild(cancel);
    row.appendChild(save);
    form.appendChild(textarea);
    form.appendChild(row);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      triage(annotation.id, "edited", textarea.value, base);
    });
    textarea.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeEditForm(annotation.id);
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        triage(annotation.id, "edited", textarea.value, base);
      }
    });
    return form;
  }

  function findCard(annotationId) {
    const cards = root.querySelectorAll(".remark");
    for (const card of cards) {
      if (card.dataset.annotationId === annotationId) {
        return card;
      }
    }
    return null;
  }

  function openEditForm(annotationId) {
    if (state.editingId && state.editingId !== annotationId) {
      closeEditForm(state.editingId);
    }
    const card = findCard(annotationId);
    if (!card) {
      return;
    }
    const form = card.querySelector(".edit-form");
    if (!form) {
      return;
    }
    form.hidden = false;
    state.editingId = annotationId;
    const textarea = form.querySelector("textarea");
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function closeEditForm(annotationId) {
    const card = findCard(annotationId);
    if (state.editingId === annotationId) {
      state.editingId = null;
    }
    if (!card) {
      return;
    }
    const form = card.querySelector(".edit-form");
    if (form) {
      form.hidden = true;
    }
    const edit = card.querySelector('[data-triage="edited"]');
    if (edit) {
      edit.focus();
    }
  }

  function triage(annotationId, target, body, baseBody) {
    const card = findCard(annotationId);
    if (!card || !state.review || !canWrite || writing) {
      return;
    }
    const input = { annotationId, state: target, origin: "human" };
    if (target === "edited") {
      Object.assign(input, { body, baseBody });
    }
    card.setAttribute("aria-busy", "true");
    const previous = findAnnotation(annotationId);
    void write(
      () => client.triage(input),
      (updated) => {
        if (previous && updated && updated.id === annotationId) {
          mergeAnnotation(updated);
          undoStack.push({
            label: t("actionEdit"),
            undo: [
              {
                annotationId,
                patch: { body: previous.body, triage: previous.triage },
              },
            ],
            redo: [{ annotationId, patch: { body: updated.body, triage: updated.triage } }],
          });
          redoStack = [];
        }
        if (state.editingId === annotationId) {
          state.editingId = null;
        }
        status(
          target === "edited"
            ? "Remark edited."
            : target === "accepted"
              ? "Remark accepted."
              : "Remark rejected.",
        );
        refreshReview(() => restoreFocus(annotationId));
      },
      (reason) => {
        card.setAttribute("aria-busy", "false");
        card.querySelector(".field-error").textContent = reason;
      },
    );
  }

  // ---- Selecting, deleting, accepting, undo --------------------------------

  // The value a patch field has on a record, so a change can be reverted exactly.
  function fieldValue(annotation, field) {
    switch (field) {
      case "queued":
        return Boolean(annotation.queuedAt);
      case "deleted":
        return Boolean(annotation.deletedAt);
      case "color":
        return annotation.color ?? null;
      default:
        return annotation[field];
    }
  }

  function mergeAnnotation(annotation) {
    const list = state.review.annotations || (state.review.annotations = []);
    const index = list.findIndex((entry) => entry.id === annotation.id);
    if (index < 0) {
      list.push(annotation);
    } else {
      list[index] = annotation;
    }
  }

  // Sends changes as one step and returns the changes that revert it, built from the
  // records as they were. Each change carries the history length it was based on,
  // so a remark that changed meanwhile is refused instead of overwritten.
  async function sendChanges(changes) {
    const before = new Map();
    const payload = changes.map((change) => {
      const current = findAnnotation(change.annotationId);
      if (current) {
        before.set(current.id, current);
      }
      return {
        annotationId: change.annotationId,
        patch: change.patch,
        ...(current ? { expect: { historyLength: (current.history || []).length } } : {}),
      };
    });
    const { annotations } = await client.bulk({ documentId: state.documentId, changes: payload });
    const inverse = [];
    for (const change of changes) {
      const previous = before.get(change.annotationId);
      if (!previous) {
        continue;
      }
      const patch = {};
      for (const field of Object.keys(change.patch)) {
        patch[field] = fieldValue(previous, field);
      }
      inverse.push({ annotationId: change.annotationId, patch });
    }
    return { annotations, inverse };
  }

  function perform(changes, label, done) {
    if (!changes.length || !state.review || !canWrite) {
      return;
    }
    const documentId = state.documentId;
    void write(
      () => sendChanges(changes),
      ({ annotations, inverse }) => {
        if (state.documentId !== documentId) {
          return;
        }
        annotations.forEach(mergeAnnotation);
        undoStack.push({ label, undo: inverse, redo: changes });
        if (undoStack.length > 100) {
          undoStack.shift();
        }
        redoStack = [];
        afterChange();
        if (done) {
          done();
        }
      },
      (reason) => {
        // A conflict with another window: show the current stand instead of a stale mark.
        status(reason);
        refreshReview();
      },
    );
  }

  // When the last remark change happened; Ctrl+Z undoes whichever came last.
  let lastRemarkChangeAt = 0;
  function afterChange() {
    lastRemarkChangeAt = Date.now();
    for (const id of Array.from(state.selected)) {
      const entry = findAnnotation(id);
      if (!entry || !isShown(entry)) {
        state.selected.delete(id);
      }
    }
    renderDocText();
    renderRemarks();
    updateControls();
  }

  function stepHistory(direction) {
    if (!state.review || !canWrite || writing) {
      return;
    }
    const from = direction === "undo" ? undoStack : redoStack;
    const entry = from.pop();
    if (!entry) {
      status(t(direction === "undo" ? "nothingToUndo" : "nothingToRedo"));
      updateControls();
      return;
    }
    const documentId = state.documentId;
    void write(
      () => sendChanges(direction === "undo" ? entry.undo : entry.redo),
      ({ annotations }) => {
        if (state.documentId !== documentId) {
          return;
        }
        annotations.forEach(mergeAnnotation);
        (direction === "undo" ? redoStack : undoStack).push(entry);
        status(t(direction === "undo" ? "undone" : "redone", { label: entry.label }));
        afterChange();
      },
      (reason) => {
        // The remark changed meanwhile: the step is dropped, nothing is half applied.
        status(t("undoFailed", { reason }));
        refreshReview();
      },
    );
  }

  function resetHistory() {
    undoStack = [];
    redoStack = [];
    state.selected.clear();
    state.cycle = null;
  }

  function deleteRemarks(ids) {
    const present = ids.filter((id) => {
      const entry = findAnnotation(id);
      return entry && !entry.deletedAt;
    });
    perform(
      present.map((annotationId) => ({ annotationId, patch: { deleted: true } })),
      t("actionDelete"),
      () => {
        if (touching) {
          const undo = () => stepHistory("undo");
          statusWithAction(t("touchDeleted", { count: present.length }), t("undo"), undo);
        } else {
          status(t("deleted", { count: present.length }));
        }
      },
    );
  }

  function acceptRemarks(ids) {
    const changes = [];
    for (const id of ids) {
      const entry = findAnnotation(id);
      if (!entry || entry.deletedAt) {
        continue;
      }
      // Pending agent suggestions become accepted; a person's own or edited remark keeps its state.
      const patch =
        entry.triage === "accepted" || entry.triage === "edited"
          ? { queued: true }
          : { triage: "accepted", queued: true };
      changes.push({ annotationId: id, patch });
    }
    perform(changes, t("actionAccept"), () => status(t("accepted")));
  }

  function rejectRemarks(ids) {
    perform(
      ids
        .filter((id) => findAnnotation(id) && !findAnnotation(id).deletedAt)
        .map((annotationId) => ({ annotationId, patch: { triage: "rejected" } })),
      t("actionReject"),
      () => status(t("rejected")),
    );
  }

  function pickMarks(ids, additive) {
    if (!additive) {
      state.selected.clear();
    }
    for (const id of ids) {
      if (additive && state.selected.has(id)) {
        state.selected.delete(id);
      } else {
        state.selected.add(id);
      }
    }
    syncSelection();
    const count = state.selected.size;
    if (count) {
      status(count === 1 ? t("selectedOne") : t("selected", { count }));
    }
  }

  function clearSelection() {
    if (!state.selected.size) {
      return false;
    }
    state.selected.clear();
    state.cycle = null;
    syncSelection();
    return true;
  }

  function syncSelection() {
    each(root.querySelectorAll("mark[data-annotation-id]"), (mark) => {
      mark.classList.toggle("is-selected", state.selected.has(mark.dataset.annotationId));
    });
    each(root.querySelectorAll(".remark[data-annotation-id]"), (card) => {
      card.dataset.selected = state.selected.has(card.dataset.annotationId) ? "true" : "false";
    });
    const count = state.selected.size;
    const button = el("delete-selected");
    if (button) {
      button.querySelector("span").textContent =
        count > 1 ? t("deleteSelected") + " (" + count + ")" : t("deleteSelected");
    }
    updateEditControls();
    syncTouchBar();
  }

  function updateEditControls() {
    const disabled = !canWrite || writing || !state.review;
    const remove = el("delete-selected");
    if (remove) {
      remove.disabled = disabled || state.selected.size === 0;
    }
    const undo = el("undo");
    if (undo) {
      undo.disabled = disabled || undoStack.length === 0;
    }
    const redo = el("redo");
    if (redo) {
      redo.disabled = disabled || redoStack.length === 0;
    }
  }

  // The marks under a click, innermost first; overlapping marks nest or stack.
  function marksAt(event) {
    const ids = [];
    const add = (node) => {
      const id = node && node.dataset && node.dataset.annotationId;
      if (id && !ids.includes(id)) {
        ids.push(id);
      }
    };
    let node =
      event.target && event.target.closest
        ? event.target.closest("mark[data-annotation-id]")
        : null;
    while (node) {
      add(node);
      node = node.parentElement ? node.parentElement.closest("mark[data-annotation-id]") : null;
    }
    if (typeof root.elementsFromPoint === "function") {
      for (const hit of root.elementsFromPoint(event.clientX, event.clientY)) {
        if (hit.matches && hit.matches("mark[data-annotation-id]")) {
          add(hit);
        }
      }
    }
    return ids;
  }

  function clickMark(event) {
    if (!state.review || event.button !== 0) {
      return;
    }
    // The click that ends a mouse selection is no choice of a mark; a tap always is.
    const range = touching ? null : currentRange();
    if (range && !range.collapsed && range.toString().trim()) {
      return;
    }
    const ids = marksAt(event);
    if (!ids.length) {
      const selecting = state.tool === "select" || touching;
      if (selecting && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        clearSelection();
      }
      return;
    }
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    const key = ids.join(",");
    let id = ids[0];
    // Clicking the same spot again moves through the marks that overlap there.
    if (!additive && state.cycle && state.cycle.key === key) {
      state.cycle.index = (state.cycle.index + 1) % ids.length;
      id = ids[state.cycle.index];
    } else {
      state.cycle = { key, index: 0 };
    }
    pickMarks([id], additive);
    const card = findCard(id);
    // On touch the bar shows the remark; jumping to its card would leave the passage.
    if (!touching && card && card.scrollIntoView) {
      card.scrollIntoView({ block: "nearest" });
    }
  }

  function isTypingTarget(target) {
    const node = target && target.closest ? target : null;
    return Boolean(
      node &&
      (node.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']") ||
        node.isContentEditable),
    );
  }

  function editKeys(event) {
    if (menuKeys(event)) {
      return;
    }
    if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") {
      if (state.review && !isTypingTarget(event.target)) {
        event.preventDefault();
        keyboardMenu();
      }
      return;
    }
    if (isTypingTarget(event.composedPath ? event.composedPath()[0] : event.target)) {
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (mod && key === "z") {
      event.preventDefault();
      // Right after "Abnehmen"/"Zurückgeben" Ctrl+Z withdraws that decision first.
      if (!event.shiftKey && undoDecisionKey()) {
        return;
      }
      stepHistory(event.shiftKey ? "redo" : "undo");
      return;
    }
    if (mod && key === "y") {
      event.preventDefault();
      stepHistory("redo");
      return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && state.selected.size) {
      event.preventDefault();
      deleteRemarks([...state.selected]);
      return;
    }
    if (!mod && !event.altKey && state.review) {
      const tool = Object.keys(TOOL_KEYS).find((name) => TOOL_KEYS[name].toLowerCase() === key);
      if (tool) {
        chooseTool(tool);
      }
    }
  }

  function chooseTool(tool) {
    state.tool = tool;
    each(root.querySelectorAll("[data-tool]"), function (other) {
      other.setAttribute("aria-pressed", other.dataset.tool === tool ? "true" : "false");
    });
    for (const pane of [el("doc"), el("pages")]) {
      pane.classList.toggle("selecting", tool === "select");
    }
  }

  // ---- Context menu (right click, long press, Shift+F10 / menu key) --------

  const TOOL_KEYS = {
    select: "V",
    highlight: "H",
    underline: "U",
    strikethrough: "S",
    comment: "C",
  };
  const COLORS = ["yellow", "green", "blue", "pink", "orange"];
  let menuReturn = null;

  function isEmptyMark(annotation) {
    return (
      isShown(annotation) &&
      ["highlight", "underline", "strikethrough"].includes(annotation.tool) &&
      !String(annotation.body || "").trim() &&
      !annotation.proposal &&
      !(annotation.replies || []).length
    );
  }

  function removeEmptyMarks() {
    const ids = ((state.review && state.review.annotations) || [])
      .filter(isEmptyMark)
      .map((entry) => entry.id);
    deleteRemarks(ids);
  }

  function updateEmptyMarks() {
    const button = el("remove-empty");
    if (!button) {
      return;
    }
    const count = ((state.review && state.review.annotations) || []).filter(isEmptyMark).length;
    button.hidden = count === 0;
    button.textContent = t("emptyMarks", { count });
    button.title = shortcutTip(t("emptyMarksTip"));
    button.disabled = !canWrite || writing || count === 0;
  }

  function copyText(text) {
    if (!text) {
      return;
    }
    const clipboard = window.navigator && window.navigator.clipboard;
    const done = () => status(t("copied"));
    if (clipboard && clipboard.writeText) {
      clipboard.writeText(text).then(done, () => status(text));
    } else {
      done();
    }
  }

  function markText(id) {
    const entry = findAnnotation(id);
    const quote = entry && entry.anchor && entry.anchor.quote;
    if (typeof quote === "string" && quote) {
      return quote;
    }
    return [...root.querySelectorAll('mark[data-annotation-id="' + id + '"]')]
      .map((mark) => mark.textContent)
      .join("");
  }

  // A tap on a control may collapse the native selection first: the last passage counts.
  function refreshSelection() {
    if (!touching || docSelection()) {
      captureSelection();
    }
  }

  function commentOnSelection() {
    refreshSelection();
    chooseTool("comment");
    el("remark").focus();
    if (touching) {
      // Focus alone may leave the field half below the edge, where the keyboard opens.
      el("remark").closest(".composer").scrollIntoView?.({ block: "center" });
    }
  }

  function quickMark(tool) {
    refreshSelection();
    const anchor = selection;
    if (!anchor || !state.review || !canWrite) {
      return;
    }
    const documentId = state.documentId;
    void write(
      () => client.annotate({ documentId, tool, body: "", ...anchorPayload(anchor) }),
      (created) => {
        if (
          created &&
          created.id &&
          state.documentId === documentId &&
          !findAnnotation(created.id)
        ) {
          mergeAnnotation(created);
          undoStack.push({
            label: t("actionCreate"),
            undo: [{ annotationId: created.id, patch: { deleted: true } }],
            redo: [{ annotationId: created.id, patch: { deleted: false } }],
          });
          redoStack = [];
        }
        dropSelection();
        afterChange();
      },
      (reason) => status(reason),
    );
  }

  function menuItem(label, run, options = {}) {
    const item = document.createElement("button");
    item.type = "button";
    item.setAttribute("role", options.role || "menuitem");
    item.className = "ctx-item";
    if (options.checked !== undefined) {
      item.setAttribute("aria-checked", options.checked ? "true" : "false");
    }
    if (options.swatch) {
      const dot = document.createElement("span");
      dot.className = "ctx-swatch";
      dot.dataset.color = options.swatch;
      item.appendChild(dot);
    }
    const text = document.createElement("span");
    text.textContent = label;
    item.appendChild(text);
    if (options.hint) {
      const hint = document.createElement("kbd");
      hint.textContent = options.hint;
      item.appendChild(hint);
    }
    if (options.disabled) {
      item.disabled = true;
      item.setAttribute("aria-disabled", "true");
    }
    if (options.title) {
      item.title = options.title;
    }
    item.addEventListener("click", () => {
      closeMenu();
      run();
    });
    return item;
  }

  function menuGroup(label) {
    const heading = document.createElement("p");
    heading.className = "ctx-heading";
    heading.setAttribute("role", "presentation");
    heading.textContent = label;
    return heading;
  }

  function menuSeparator() {
    const line = document.createElement("hr");
    line.setAttribute("role", "separator");
    return line;
  }

  function markerMenu(ids) {
    const entries = ids.map(findAnnotation).filter(Boolean);
    const first = entries[0];
    const items = [];
    const writable = canWrite && !writing;
    if (entries.length === 1) {
      items.push(menuItem(t("menuEdit"), () => openEditForm(first.id), { disabled: !writable }));
    }
    items.push(menuGroup(t("menuType")));
    for (const [tool, key] of [
      ["highlight", "menuHighlight"],
      ["underline", "menuUnderline"],
      ["strikethrough", "menuStrike"],
      ["comment", "menuComment"],
    ]) {
      const needsText =
        tool === "comment" && entries.some((entry) => !String(entry.body || "").trim());
      items.push(
        menuItem(
          t(key),
          () =>
            perform(
              entries
                .filter((entry) => entry.tool !== tool)
                .map((entry) => ({ annotationId: entry.id, patch: { tool } })),
              t("actionChange"),
            ),
          {
            role: "menuitemradio",
            checked: entries.every((entry) => entry.tool === tool),
            disabled: !writable || needsText,
            ...(needsText ? { title: t("menuCommentNeedsText") } : {}),
          },
        ),
      );
    }
    items.push(menuGroup(t("menuColor")));
    const colorKeys = {
      yellow: "colorYellow",
      green: "colorGreen",
      blue: "colorBlue",
      pink: "colorPink",
      orange: "colorOrange",
    };
    for (const color of [...COLORS, null]) {
      items.push(
        menuItem(
          color ? t(colorKeys[color]) : t("menuNoColor"),
          () =>
            perform(
              entries
                .filter((entry) => (entry.color ?? null) !== color)
                .map((entry) => ({ annotationId: entry.id, patch: { color } })),
              t("actionChange"),
            ),
          {
            role: "menuitemradio",
            checked: entries.every((entry) => (entry.color ?? null) === color),
            disabled: !writable,
            ...(color ? { swatch: color } : {}),
          },
        ),
      );
    }
    items.push(menuSeparator());
    items.push(menuItem(t("accept"), () => acceptRemarks(ids), { disabled: !writable }));
    items.push(menuItem(t("reject"), () => rejectRemarks(ids), { disabled: !writable }));
    items.push(
      menuItem(t("deleteOne"), () => deleteRemarks(ids), {
        disabled: !writable,
        hint: IS_MAC ? "\u232b" : uiLocale() === "de" ? "Entf" : "Del",
      }),
    );
    items.push(menuSeparator());
    items.push(menuItem(t("menuCopy"), () => copyText(ids.map(markText).join("\n"))));
    return items;
  }

  function selectionMenu(text) {
    const writable = canWrite && !writing;
    return [
      menuItem(t("menuHighlight"), () => quickMark("highlight"), {
        disabled: !writable,
        hint: "H",
      }),
      menuItem(t("menuUnderline"), () => quickMark("underline"), {
        disabled: !writable,
        hint: "U",
      }),
      menuItem(t("menuStrike"), () => quickMark("strikethrough"), {
        disabled: !writable,
        hint: "S",
      }),
      menuItem(t("menuComment"), commentOnSelection, { disabled: !writable, hint: "C" }),
      menuSeparator(),
      menuItem(t("menuCopy"), () => copyText(text)),
    ];
  }

  function generalMenu() {
    const writable = canWrite && !writing;
    return [
      menuItem(t("undo"), () => stepHistory("undo"), {
        disabled: !writable || !undoStack.length,
        hint: IS_MAC ? "\u2318Z" : "Ctrl+Z",
      }),
      menuItem(t("redo"), () => stepHistory("redo"), {
        disabled: !writable || !redoStack.length,
        hint: IS_MAC ? "\u21e7\u2318Z" : "Ctrl+Y",
      }),
    ];
  }

  function docSelectionText() {
    const range = currentRange();
    if (!range || range.collapsed) {
      return "";
    }
    const inside = [range.startContainer, range.endContainer].some(
      (node) => el("doc").contains(node) || el("pages").contains(node),
    );
    return inside ? String(window.getSelection()) : "";
  }

  // Fixed boxes resolve against the viewport, or against the view where size containment
  // still implies layout containment. Measure the origin instead of assuming one.
  function placeFixed(node, left, top) {
    node.style.left = "0px";
    node.style.top = "0px";
    const origin = node.getBoundingClientRect();
    node.style.left = left - origin.left + "px";
    node.style.top = top - origin.top + "px";
  }

  function openMenu(items, x, y) {
    const menu = el("ctx-menu");
    menuReturn = root.activeElement || null;
    menu.replaceChildren(...items);
    menu.hidden = false;
    const width = menu.offsetWidth || 220;
    const height = menu.offsetHeight || 300;
    const maxX = (window.innerWidth || 1024) - width - 8;
    const maxY = (window.innerHeight || 768) - height - 8;
    placeFixed(menu, Math.max(8, Math.min(x, maxX)), Math.max(8, Math.min(y, maxY)));
    const first = menu.querySelector(".ctx-item:not(:disabled)");
    if (first) {
      first.focus();
    }
  }

  function closeMenu() {
    const menu = el("ctx-menu");
    if (!menu || menu.hidden) {
      return false;
    }
    menu.hidden = true;
    menu.replaceChildren();
    if (menuReturn && menuReturn.focus) {
      menuReturn.focus();
    }
    menuReturn = null;
    return true;
  }

  function menuFor(target, x, y) {
    if (!state.review) {
      return;
    }
    const mark = target && target.closest ? target.closest("mark[data-annotation-id]") : null;
    const text = docSelectionText();
    if (mark && !text) {
      const id = mark.dataset.annotationId;
      if (!state.selected.has(id)) {
        pickMarks([id], false);
      }
      openMenu(markerMenu([...state.selected]), x, y);
      return;
    }
    if (text) {
      openMenu(selectionMenu(text), x, y);
      return;
    }
    openMenu(generalMenu(), x, y);
  }

  function menuKeys(event) {
    const menu = el("ctx-menu");
    if (menu.hidden) {
      return false;
    }
    const items = [...menu.querySelectorAll(".ctx-item:not(:disabled)")];
    const index = items.indexOf(root.activeElement);
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      return true;
    }
    const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (move) {
      event.preventDefault();
      const next = items[(index + move + items.length) % items.length];
      if (next) {
        next.focus();
      }
      return true;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const next = event.key === "Home" ? items[0] : items[items.length - 1];
      if (next) {
        next.focus();
      }
      return true;
    }
    return false;
  }

  function keyboardMenu() {
    const ids = [...state.selected];
    if (ids.length) {
      const mark = root.querySelector('mark[data-annotation-id="' + ids[0] + '"]');
      const rect = mark && mark.getBoundingClientRect();
      openMenu(markerMenu(ids), rect ? rect.left : 40, rect ? rect.bottom + 4 : 40);
      return;
    }
    const text = docSelectionText();
    const pane = el("doc").hidden ? el("pages") : el("doc");
    const box = pane.getBoundingClientRect();
    openMenu(text ? selectionMenu(text) : generalMenu(), box.left + 24, box.top + 24);
  }

  function bindMenu() {
    for (const pane of [el("doc"), el("pages")]) {
      on(pane, "contextmenu", (event) => {
        // A long press belongs to the system's text selection; the touch bar offers the actions.
        if (!state.review || touching) {
          return;
        }
        event.preventDefault();
        menuFor(event.target, event.clientX, event.clientY);
      });
    }
    on(root, "pointerdown", (event) => {
      const menu = el("ctx-menu");
      if (!menu.hidden && !menu.contains(event.target)) {
        closeMenu();
      }
    });
    on(el("remove-empty"), "click", removeEmptyMarks);
  }

  function restoreFocus(annotationId) {
    const card = findCard(annotationId);
    if (card) {
      card.focus();
    }
  }

  function renderVerdict() {
    const verdict = state.review.verdict;
    const latest = slot("verdict-latest");
    latest.textContent = "";
    latest.title = "";
    if (verdict) {
      const decision = document.createElement("span");
      decision.className = "decision " + (DECISION_TONES[verdict.decision] || "toned-muted");
      decision.textContent = DECISION_LABELS[verdict.decision] || verdict.decision;
      latest.appendChild(decision);
      latest.appendChild(
        document.createTextNode(
          " \u00b7 " +
            (verdict.decidedBy || "reviewer") +
            " \u00b7 " +
            shortDate(verdict.decidedAt) +
            (verdict.note ? " \u00b7 " + verdict.note : ""),
        ),
      );
      const open = Array.isArray(verdict.unresolvedAnnotationIds)
        ? verdict.unresolvedAnnotationIds.length
        : 0;
      latest.title =
        "Decided " + (verdict.decidedAt || "") + (open ? " with " + open + " open remark(s)" : "");
    } else {
      latest.textContent = "No verdict yet.";
    }
    updateVerdictControls();
  }

  function updateVerdictControls() {
    each(root.querySelectorAll(".decisions button"), function (button) {
      button.setAttribute(
        "aria-pressed",
        button.dataset.decision === state.verdictChoice ? "true" : "false",
      );
    });
    const open = openCount();
    if (state.verdictChoice === "accept" && open > 0) {
      slot("ack-text").textContent =
        "Acknowledge " + open + " open " + (open === 1 ? "remark" : "remarks") + ".";
      show(slot("ack"), true);
    } else {
      show(slot("ack"), false);
      el("verdict-ack").checked = false;
    }
  }

  function recordVerdict() {
    if (!state.documentId || !state.review) {
      return;
    }
    const error = slot("verdict-error");
    error.textContent = "";
    const decision = state.verdictChoice;
    if (!decision) {
      error.textContent = "Choose accept, rework, reject or hold first.";
      return;
    }
    const open = openCount();
    const acknowledged = el("verdict-ack").checked;
    if (decision === "accept" && open > 0 && !acknowledged) {
      error.textContent =
        "Accept leaves " +
        open +
        " open " +
        (open === 1 ? "remark" : "remarks") +
        ". Acknowledge them or choose another decision.";
      return;
    }

    const payload = { documentId: state.documentId, decision };
    const note = el("verdict-note").value.trim();
    if (note.length > 0) {
      payload.note = note;
    }
    if (decision === "accept" && acknowledged) {
      payload.acknowledgedOpenAnnotations = true;
    }

    void write(
      () => client.verdict(payload),
      () => {
        status("Verdict recorded.");
        state.verdictChoice = null;
        el("verdict-note").value = "";
        el("verdict-ack").checked = false;
        refreshReview();
      },
      (reason) => {
        error.textContent = reason;
      },
    );
  }

  function writeBack() {
    if (!state.review || !canWrite || writing) {
      return;
    }
    const button = el("writeback");
    const error = slot("writeback-error");
    error.textContent = "";
    button.textContent = "Writing back…";
    void write(
      () => client.writeBack({ documentId: state.documentId }),
      (result) => {
        button.textContent = "Write back revision";
        const applied = Array.isArray(result.appliedAnnotationIds)
          ? result.appliedAnnotationIds.length
          : 0;
        const skipped = Array.isArray(result.skipped) ? result.skipped : [];
        status("Revision created.");
        refreshReview(function () {
          const note = slot("revision-note");
          note.textContent =
            "Revision " +
            shortId(result.id) +
            " \u00b7 " +
            applied +
            " applied" +
            (skipped.length ? " \u00b7 " + skipped.length + " skipped" : "");
          if (skipped.length) {
            note.title = skipped
              .map(function (entry) {
                return entry.annotationId + ": " + entry.reason;
              })
              .join("\n");
          }
        });
      },
      (reason) => {
        button.textContent = "Write back revision";
        error.textContent = reason;
      },
    );
  }

  // ---- Automatic pre-review ------------------------------------------------
  // The state belongs to the document. It is polled while a run is active, and a
  // finished run refreshes the review so its pending suggestions appear in place.

  function stopPrePoll() {
    if (prePoll) {
      window.clearTimeout(prePoll);
      prePoll = null;
    }
  }

  function preannotationText(entry) {
    if (!entry || !entry.status) {
      return "";
    }
    if (entry.enabled === false) {
      return "Automatic suggestions are off in the plugin config.";
    }
    const model = entry.model || "the configured agent model";
    switch (entry.status) {
      case "none":
        return "No automatic suggestions yet.";
      case "queued":
        return "Suggestions are queued\u2026";
      case "running":
        return "Suggestions are running with " + model + "\u2026";
      case "done": {
        const placed = typeof entry.count === "number" ? entry.count : 0;
        const rest = entry.dropped > 0 ? " \u00b7 " + entry.dropped + " not placed" : "";
        return "Suggestions ready: " + placed + rest;
      }
      case "failed":
        return "Suggestions failed: " + (entry.reason || "unknown error");
      case "unavailable":
        return "Suggestions unavailable: " + (entry.reason || model + " not reachable");
      case "skipped":
        return "Suggestions skipped: " + (entry.reason || "not possible for this file");
      default:
        return "";
    }
  }

  function renderPreannotation() {
    const box = slot("preannotation");
    if (!box) {
      return;
    }
    const supported = typeof client.preAnnotationStatus === "function";
    show(box, Boolean(state.review) && supported);
    if (!state.review || !supported) {
      return;
    }
    const entry = state.preannotation;
    const text = preannotationText(entry);
    const node = slot("preannotation-state");
    node.textContent = text;
    node.title = Array.isArray(entry?.droppedReasons) ? entry.droppedReasons.join("\n") : "";
    const button = el("preannotate");
    const busy = Boolean(entry) && ["queued", "running"].includes(entry.status);
    const off = Boolean(entry) && entry.enabled === false;
    const reason = !canWrite
      ? "Requires write access."
      : off
        ? "Automatic suggestions are off in the plugin config."
        : busy
          ? "Suggestions are already being generated."
          : !entry
            ? "Loading the suggestion state\u2026"
            : "";
    button.disabled = Boolean(reason) || writing || Boolean(waiting);
    button.title =
      reason ||
      "Generate pending suggestions for this document with " +
        ((entry && entry.model) || "the configured model");
  }

  async function loadPreannotation(follow) {
    const documentId = state.documentId;
    if (!documentId || !active() || typeof client.preAnnotationStatus !== "function") {
      return;
    }
    try {
      const next = await client.preAnnotationStatus(documentId);
      if (!active() || state.documentId !== documentId) {
        return;
      }
      const before = state.preannotation;
      state.preannotation = next && next.status ? next : { status: "none" };
      renderPreannotation();
      if (["queued", "running"].includes(state.preannotation.status)) {
        watchPreannotation();
        return;
      }
      if (follow && before && ["queued", "running"].includes(before.status) && state.review) {
        if (state.preannotation.status === "done") {
          status("Suggestions ready: " + (state.preannotation.count ?? 0) + ".");
        }
        refreshReview();
      }
    } catch {
      if (!active() || state.documentId !== documentId) {
        return;
      }
      if (!state.preannotation) {
        // Nothing loaded yet: name the failure and keep the button usable instead of
        // leaving a dead "Loading the suggestion state…".
        state.preannotation = {
          status: "failed",
          enabled: true,
          reason: "The suggestion state could not be loaded.",
        };
        renderPreannotation();
        return;
      }
      if (follow) {
        watchPreannotation();
      }
    }
  }

  function watchPreannotation() {
    stopPrePoll();
    const entry = state.preannotation;
    const documentId = state.documentId;
    if (!entry || !["queued", "running"].includes(entry.status) || !active()) {
      return;
    }
    prePoll = window.setTimeout(function () {
      prePoll = null;
      if (!active() || state.documentId !== documentId) {
        return;
      }
      void loadPreannotation(true);
    }, 2000);
  }

  function generateSuggestions() {
    if (!state.review || !canWrite || writing || !active()) {
      return;
    }
    const documentId = state.documentId;
    const error = slot("writeback-error");
    error.textContent = "";
    void write(
      () => client.requestPreAnnotation(documentId),
      (next) => {
        if (state.documentId !== documentId) {
          return;
        }
        state.preannotation = next && next.status ? next : { status: "queued" };
        renderPreannotation();
        watchPreannotation();
        status("Generating suggestions\u2026");
      },
      (reason) => {
        if (state.documentId !== documentId) {
          return;
        }
        error.textContent = "Suggestions could not start: " + reason;
      },
    );
  }

  function updateRevisionControls() {
    const review = state.review;
    const origin = review?.origin;
    let reason = "";
    if (!canWrite) {
      reason = "Requires write access.";
    } else if (!client.dockAvailable) {
      reason = "Open in the Control UI to use the agent dock.";
    } else if (!origin || !review.reviewToken) {
      reason = "Review context unavailable.";
    } else if (!["text", "markdown", "latex"].includes(review.document.format)) {
      reason = "Word and PDF: use Write back revision for an annotated copy.";
    } else if (waiting) {
      reason = "Waiting for a revision. See the dock for progress.";
    } else if (
      !review.annotations.some(
        (entry) => isOpen(entry) && ["accepted", "edited"].includes(entry.triage),
      )
    ) {
      reason = "No open accepted or edited remarks.";
    }
    const button = el("revise");
    // Available during live review and Mark & speak too; a click settles the speech first.
    button.disabled = Boolean(reason) || writing;
    button.title = reason || "Apply remarks in a new revision with " + origin.agentId;
    slot("agent-note").textContent = [
      origin && "Agent: " + origin.agentId + (origin.fallback ? " (fallback)" : ""),
      revising,
      reason,
    ]
      .filter(Boolean)
      .join(" · ");
    el("refresh-review").disabled = writing || !review;
    show(el("stop-waiting"), Boolean(waiting));
  }

  function stopWaiting() {
    if (waiting) {
      window.clearTimeout(waiting.timer);
    }
    waiting = null;
  }

  // Check only the revision pointer while the agent works. Never replay a send.
  function watchRevision(review) {
    const job = { deadline: Date.now() + 15 * 60_000 };
    waiting = job;
    const current = () => active() && waiting === job;
    async function check() {
      if (!current()) {
        return;
      }
      try {
        const id = await client.revisionId(review.document.id);
        if (!current()) {
          return;
        }
        if (id !== review.revisionId) {
          await loadReview(review.document.id, null, true);
          if (!current()) {
            return;
          }
        }
      } catch {
        // A temporary disconnect need not interrupt the agent.
      }
      if (!current()) {
        return;
      }
      if (Date.now() >= job.deadline) {
        stopWaiting();
        updateControls();
        slot("writeback-error").textContent =
          "No new revision detected. Check the dock and refresh before retrying.";
        return;
      }
      job.timer = window.setTimeout(check, 4000);
    }
    job.timer = window.setTimeout(check, 1500);
  }

  // Closes the microphone and waits until every spoken segment is saved on its remark.
  // A failed save holds the start: nothing half-saved goes into the agent's remark list.
  async function settleSpeech() {
    if (!speech) {
      return;
    }
    if (live.mode !== "manual" || live.phase !== "idle" || live.open.size) {
      revising = "Saving speech before applying remarks\u2026";
      status("Saving speech before applying remarks\u2026");
      updateRevisionControls();
    }
    stopSpeech();
    await speech.stop();
    const deadline = Date.now() + 30_000;
    while (active() && (live.open.size || live.phase === "saving")) {
      if (live.blocked.size) {
        throw new Error(
          "What you said could not be saved. Use Retry in the live bar before applying remarks.",
        );
      }
      if (Date.now() >= deadline) {
        throw new Error("The speech is still being saved. Wait a moment and retry.");
      }
      await new Promise(function (resolve) {
        window.setTimeout(resolve, 100);
      });
    }
  }

  function startRevision(acceptAfter) {
    if (el("revise").disabled) {
      return;
    }
    const accept = acceptAfter === true;
    const review = state.review;
    const current = () => active() && state.review === review;
    const error = slot("writeback-error");
    error.textContent = "";
    let started = false;
    void write(
      async () => {
        await settleSpeech();
        if (!current()) {
          revising = "";
          return;
        }
        started = (await client.startRevision(review, current, accept)) === true;
        revising = "";
        updateRevisionControls();
      },
      () => {
        if (started && current()) {
          watchRevision(review);
          const agent = (review.origin && review.origin.agentId) || "main";
          status(t(accept ? "incorporateAcceptStarted" : "incorporateStarted", { agent }));
          void loadDocuments();
          refreshReview();
        }
      },
      (reason) => {
        revising = "";
        renderLive();
        error.textContent = reason + " Check the dock before retrying.";
      },
    );
  }

  function renderRevisionNote(review) {
    const history = slot("history");
    history.replaceChildren();
    const revisions = new Map((review.revisions || []).map((entry) => [entry.id, entry]));
    if (review.currentRevision) {
      revisions.set(review.revisionId, review.currentRevision);
    }
    const latest = revisions.get(review.revisionId);
    slot("revision-note").textContent =
      "History & diff · " +
      (latest?.appliedAnnotationIds?.length || 0) +
      " applied · " +
      (latest?.skipped?.filter((item) => !item.noChange).length || 0) +
      " skipped";
    for (const entry of [...revisions.values()].toReversed()) {
      const row = document.createElement("p");
      row.textContent = [
        entry.id === review.revisionId && "Current",
        entry.id,
        entry.createdAt,
        ...(entry.appliedAnnotationIds || []).map((id) => "Applied: " + id),
        ...(entry.skipped || []).map(
          (item) => (item.noChange ? "No change: " : "") + item.annotationId + ": " + item.reason,
        ),
      ]
        .filter(Boolean)
        .join(" · ");
      history.appendChild(row);
      if (entry.diff?.patch) {
        const patch = document.createElement("pre");
        patch.textContent = entry.diff.patch;
        history.appendChild(patch);
      }
    }
  }

  function exportReview(format) {
    if (!state.review) {
      return;
    }
    const error = slot("writeback-error");
    error.textContent = "";
    void write(
      () => client.export({ documentId: state.documentId, format }),
      (result) => {
        const name = state.review.document.name.replace(/\.[^.]+$/u, "");
        const blob = new window.Blob([result.content], {
          type: format === "json" ? "application/json" : "text/markdown",
        });
        const url = window.URL.createObjectURL(blob);
        try {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = name + "-review." + (format === "json" ? "json" : "md");
          root.appendChild(anchor);
          anchor.click();
          anchor.remove();
        } finally {
          window.URL.revokeObjectURL(url);
        }
        status("Exported " + format + (result.path ? " to " + result.path : "") + ".");
      },
      (reason) => {
        error.textContent = reason;
      },
    );
  }

  // Safari reports a selection inside a shadow root as collapsed on its host; only the
  // composed range names the real text.
  function currentRange() {
    const current = root.getSelection?.() ?? window.getSelection?.();
    let range = current?.rangeCount ? current.getRangeAt(0) : null;
    if (root.host && current?.getComposedRanges && !root.getSelection) {
      let composed;
      try {
        [composed] = current.getComposedRanges({ shadowRoots: [root] });
      } catch {
        // Safari 17 takes the roots as plain arguments.
        [composed] = current.getComposedRanges(root);
      }
      if (composed) {
        range = document.createRange();
        range.setStart(composed.startContainer, composed.startOffset);
        range.setEnd(composed.endContainer, composed.endOffset);
      }
    }
    return range;
  }

  // A selection handle dragged past the document still means the text inside it.
  function clampRange(range, container) {
    if (!range || range.collapsed) {
      return range;
    }
    const startsInside = container.contains(range.startContainer);
    const endsInside = container.contains(range.endContainer);
    if (startsInside === endsInside) {
      return range;
    }
    const clamped = document.createRange();
    clamped.selectNodeContents(container);
    if (startsInside) {
      clamped.setStart(range.startContainer, range.startOffset);
    } else {
      clamped.setEnd(range.endContainer, range.endOffset);
    }
    return clamped;
  }

  // Offsets count the document text only: live captions are CSS, not text nodes.
  function docSelection() {
    const container = el("pages").hidden ? el("doc") : el("pages");
    const range = touching ? clampRange(currentRange(), container) : currentRange();
    if (
      !range ||
      range.collapsed ||
      !container.contains(range.startContainer) ||
      !container.contains(range.endContainer)
    ) {
      return null;
    }
    if (container === el("pages") || container.classList.contains("rich")) {
      let start;
      let end;
      let firstCode;
      let lastCode;
      for (const span of container.querySelectorAll("[data-start]")) {
        if (!range.intersectsNode(span)) {
          continue;
        }
        const within = document.createRange();
        within.selectNodeContents(span);
        const length = span.textContent.length;
        let left = 0,
          right = length;
        if (span.contains(range.startContainer)) {
          within.setEnd(range.startContainer, range.startOffset);
          left = within.toString().length;
        }
        if (span.contains(range.endContainer)) {
          within.setEnd(range.endContainer, range.endOffset);
          right = within.toString().length;
        }
        if (left >= right) {
          continue;
        }
        const from = Number(span.dataset.start);
        const to = Number(span.dataset.end);
        if (to - from !== length && (left !== 0 || right !== length)) {
          return null;
        }
        const code = span.closest("code");
        if (code && lastCode === code && end !== from) {
          return null;
        }
        if (start === undefined) {
          firstCode = code;
        }
        lastCode = code;
        start ??= from + left;
        end = right === length ? to : from + right;
      }
      if (start === undefined || end <= start || firstCode !== lastCode) {
        return null;
      }
      const quote = state.review.text.slice(start, end);
      return quote.trim() ? { start, end, quote } : null;
    }
    const pre = document.createRange();
    pre.selectNodeContents(container);
    pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    const quote = range.toString();
    return quote.trim() ? { start, end: start + quote.length, quote } : null;
  }

  // Selection is not a bubbling event. Capture it at the document pane before
  // focusing the remark field collapses the browser selection.
  function captureSelection() {
    if (!state.review || !active()) {
      return;
    }
    const preview = slot("selection");
    selection = docSelection();
    if (!selection) {
      show(preview, false);
      syncTouchBar();
      return;
    }
    preview.textContent = "Selected: “" + clip(selection.quote.replace(/\s+/gu, " "), 90) + "”";
    show(preview, true);
    syncTouchBar();
  }

  // ---- Touch -------------------------------------------------------------
  // A bar at the thumb carries what right click, hover and keys do elsewhere.

  function syncTouchBar() {
    const marks = selection
      ? []
      : [...state.selected].map(findAnnotation).filter((entry) => entry && isShown(entry));
    const visible = touching && Boolean(state.review) && canWrite;
    show(el("touch-bar"), visible && Boolean(selection || marks.length));
    if (!visible) {
      return;
    }
    // A refresh hides the preview although the passage still counts.
    show(slot("selection"), Boolean(selection));
    const quote = selection ? selection.quote : marks.length === 1 ? markText(marks[0].id) : "";
    const body = marks.length === 1 ? String(marks[0].body || "").trim() : "";
    slot("touch-text").textContent =
      marks.length > 1
        ? t("selected", { count: marks.length })
        : body || (quote && "\u201e" + clip(quote.replace(/\s+/gu, " "), 160) + "\u201c");
    for (const id of ["touch-mark", "touch-comment"]) {
      show(el(id), Boolean(selection));
    }
    show(el("touch-edit"), marks.length === 1);
    show(el("touch-delete"), marks.length > 0);
    for (const id of ["touch-mark", "touch-comment", "touch-edit", "touch-delete"]) {
      el(id).disabled = writing;
    }
  }

  /** What the reviewer has chosen now; on touch it outlives the native selection. */
  function currentPassage() {
    return docSelection() || (touching ? selection : null);
  }

  function dropSelection() {
    selection = null;
    if (touching) {
      window.getSelection()?.removeAllRanges();
    }
    syncTouchBar();
  }

  // Long press, handles and "Select all" report through selectionchange alone.
  function readTouchSelection() {
    if (!active() || !state.review) {
      return;
    }
    const before = selection;
    const next = docSelection();
    if (!next && !(dismissing && before)) {
      return;
    }
    captureSelection();
    // Its own timer: the tap on a control that collapses the selection must not stop it.
    window.clearTimeout(settle);
    settle = window.setTimeout(() => followSelection(!next), 700);
  }

  function bindTouch() {
    on(root, "pointerdown", (event) => {
      touching = event.pointerType === "touch" || (coarse && event.pointerType === "pen");
      const target = event.target;
      const inDocument = el("doc").contains(target) || el("pages").contains(target);
      dismissing =
        inDocument ||
        !target.closest?.(
          "button, input, textarea, select, label, summary, a, .composer, .touch-bar, .ctx-menu",
        );
      if (touching && activeInfo && !activeInfo.contains(target)) {
        closeInfo();
      }
      syncTouchBar();
    });
    on(document, "selectionchange", () => {
      if (touching && state.review) {
        window.clearTimeout(touchRead);
        touchRead = window.setTimeout(readTouchSelection, 120);
      }
    });
    on(el("touch-mark"), "click", () => quickMark("highlight"));
    on(el("touch-comment"), "click", commentOnSelection);
    on(el("touch-edit"), "click", () => openEditForm([...state.selected][0]));
    on(el("touch-delete"), "click", () => deleteRemarks([...state.selected]));
    on(el("touch-more"), "click", () => {
      const box = el("touch-bar").getBoundingClientRect();
      const items = selection ? selectionMenu(selection.quote) : markerMenu([...state.selected]);
      openMenu(items, box.right, box.top);
    });
    on(el("touch-close"), "click", () => {
      dropSelection();
      clearSelection();
      // Speech must not keep landing on the passage the reviewer just let go.
      window.clearTimeout(settle);
      if (live.mode === "mark" && live.target) {
        void finishMarkCapture();
      } else {
        followSelection(true);
      }
    });
    on(el("pdf-zoom"), "click", () => zoomPages(!el("pages").classList.contains("zoomed")));
  }

  function anchorPayload(anchor) {
    return state.review.document && state.review.document.format === "docx"
      ? { part: "word/document.xml", start: anchor.start, end: anchor.end, quote: anchor.quote }
      : { quote: anchor.quote, range: { start: anchor.start, end: anchor.end } };
  }

  function annotate() {
    if (!canWrite || writing) {
      return;
    }
    const error = slot("annotate-error");
    error.textContent = "";
    if (!state.documentId || !state.review) {
      return;
    }
    if (!selection) {
      captureSelection();
    }
    const anchor = selection;
    if (!anchor) {
      const paged = !el("pages").hidden;
      error.textContent = !paged
        ? "Select text in the document first."
        : state.review.text
          ? "Select a passage on the page or switch to Text."
          : "This PDF has no selectable text, so a remark can't point at a passage.";
      el(paged ? "pages" : "doc").focus();
      return;
    }
    const body = el("remark").value.trim();
    // The selection tool marks nothing itself; a typed remark becomes a comment.
    const tool = state.tool === "select" ? (body ? "comment" : "highlight") : state.tool;
    if (TOOLS_REQUIRING_BODY[tool] && body.length === 0) {
      error.textContent = "A " + toolLabel(tool).toLowerCase() + " needs its remark text.";
      el("remark").focus();
      return;
    }
    const payload = {
      documentId: state.documentId,
      tool,
      body,
      ...anchorPayload(anchor),
    };
    const replacement = el("replacement").value;
    if (replacement.length > 0) {
      payload.proposal = { replacement };
    }
    const button = el("annotate");

    button.textContent = "Adding\u2026";

    const documentId = state.documentId;
    void write(
      () => client.annotate(payload),
      (created) => {
        if (created && created.id && state.documentId === documentId) {
          const known = findAnnotation(created.id);
          // A congruent mark already existed: nothing new to undo.
          if (!known) {
            mergeAnnotation(created);
            undoStack.push({
              label: t("actionCreate"),
              undo: [{ annotationId: created.id, patch: { deleted: true } }],
              redo: [{ annotationId: created.id, patch: { deleted: false } }],
            });
            redoStack = [];
          }
        }
        button.textContent = "Add remark";
        el("remark").value = "";
        el("replacement").value = "";
        status("Remark added.");
        if (touching) {
          // Close the keyboard and return to the passage.
          dropSelection();
          el("remark").blur();
          el("doc").parentElement.scrollIntoView?.({ block: "nearest" });
        }
        refreshReview();
      },
      (reason) => {
        button.textContent = "Add remark";
        error.textContent = reason;
      },
    );
  }

  // ---- Live speech -------------------------------------------------------
  // Manual never opens the microphone. Live review and Mark & speak start only
  // from an explicit click, never from a restored or reloaded page.

  function passageTarget(anchor) {
    const known = (state.review.annotations || []).find((entry) => {
      const span =
        entry.revisionId === state.review.revisionId &&
        isOpen(entry) &&
        isSpoken(entry) &&
        spanOf(entry.anchor);
      return span && span.start === anchor.start && span.end === anchor.end;
    });
    const target = {
      documentId: state.documentId,
      kind: "passage",
      anchor,
      payload: anchorPayload(anchor),
      via: SPEECH_VIA[live.mode],
      annotationId: known ? known.id : null,
      interim: "",
      queue: [],
      saving: Promise.resolve(),
    };
    target.known = Boolean(known);
    // The highlight is saved at once so the passage shows where speech goes; if nothing
    // is said before the target moves on, discardIfSilent removes it again.
    target.ready = known
      ? Promise.resolve(known.id)
      : client
          .annotate({
            documentId: target.documentId,
            tool: "highlight",
            body: "",
            via: target.via,
            ...target.payload,
          })
          .then((annotation) => {
            // The server answers with an existing congruent mark instead of a new one:
            // that mark belongs to the reviewer and is never discarded as silent.
            target.created = !findAnnotation(annotation.id);
            target.annotationId = annotation.id;
            applyAnnotation(annotation);
            return annotation.id;
          })
          .catch((error) => {
            if (active()) {
              live.error = "Couldn't mark the passage: " + errorMessage(error);
              renderLive();
            }
            return null;
          });
    return target;
  }

  // A passage selected while dictating but never spoken about must not leave an empty
  // highlight behind (four of them within three seconds was the observed case). The check
  // waits until late transcription results had their chance and keeps anything that got text.
  const SILENT_TARGET_MS = 6000;
  function discardIfSilent(target) {
    if (!target || target.kind !== "passage" || target.known || target.discarded) {
      return;
    }
    if (target.created === false) {
      return;
    }
    window.setTimeout(async () => {
      if (!active() || live.target === target) {
        return;
      }
      const annotationId = target.annotationId || (await target.ready);
      if (
        !annotationId ||
        target.queue.length ||
        target.interim ||
        live.captions.has(target) ||
        live.open.has(target) ||
        live.blocked.has(target)
      ) {
        return;
      }
      const entry = findAnnotation(annotationId);
      if (
        target.created !== true ||
        !entry ||
        entry.deletedAt ||
        !isSpoken(entry) ||
        String(entry.body || "").trim() ||
        (entry.history || []).length > 1 ||
        entry.tool !== "highlight" ||
        entry.proposal ||
        entry.color ||
        entry.queuedAt ||
        (entry.replies || []).length
      ) {
        return;
      }
      try {
        const updated = await client.update({
          annotationId,
          patch: { deleted: true },
          expect: { historyLength: (entry.history || []).length },
        });
        target.discarded = true;
        target.annotationId = null;
        target.ready = Promise.resolve(null);
        if (active() && state.review && updated && updated.documentId === state.documentId) {
          mergeAnnotation(updated);
          // Ctrl+Z brings the mark back, like any other deletion.
          undoStack.push({
            label: t("actionDelete"),
            undo: [{ annotationId, patch: { deleted: false } }],
            redo: [{ annotationId, patch: { deleted: true } }],
          });
          redoStack = [];
          afterChange();
        }
      } catch {
        // Speech reached the remark meanwhile: it stays.
      }
    }, SILENT_TARGET_MS);
  }

  function generalTarget() {
    if (!live.general || live.general.documentId !== state.documentId) {
      live.general = {
        documentId: state.documentId,
        kind: "general",
        via: SPEECH_VIA[live.mode],
        annotationId: null,
        ready: Promise.resolve(null),
        interim: "",
        queue: [],
        saving: Promise.resolve(),
      };
    }
    return live.general;
  }

  // Segments arrive in the order they were spoken. Each target saves its own segments one
  // after another; a failed save holds the later segments of that remark until Retry, so
  // a retry never lands after speech that followed it. Segment ids make a retry idempotent.
  // A passage selected again gets a new target; its speech joins the remark's open queue.
  function saveSpoken(target, text, segment) {
    const owner =
      (target.annotationId &&
        [...live.open].find((open) => open.annotationId === target.annotationId)) ||
      target;
    if (owner !== target && live.captions.delete(target)) {
      owner.interim = target.interim;
      target.interim = "";
      live.captions.add(owner);
      if (active() && owner.documentId === state.documentId) {
        decorateLive();
      }
    }
    owner.queue.push({ text, segment, via: target.via });
    live.open.add(owner);
    owner.saving = owner.saving.then(() => drainSpoken(owner));
    return owner.saving;
  }

  async function drainSpoken(target) {
    while (target.queue.length && !live.blocked.has(target)) {
      const { text, segment, via } = target.queue[0];
      const annotationId = target.annotationId || (await target.ready);
      const input = {
        documentId: target.documentId,
        segmentId: segment.id,
        capturedAt: segment.capturedAt,
        text,
        via,
      };
      if (annotationId) {
        input.annotationId = annotationId;
      } else if (target.kind === "general") {
        input.general = true;
      } else {
        Object.assign(input, target.payload);
      }
      try {
        const annotation = await client.dictate(input);
        target.queue.shift();
        target.interim = "";
        live.captions.delete(target);
        live.interim = "";
        if (annotation.ignored) {
          continue;
        }
        target.annotationId = annotation.id;
        target.ready = Promise.resolve(annotation.id);
        applyAnnotation(annotation);
      } catch (error) {
        live.blocked.add(target);
        live.error = "Couldn't save what you said: " + errorMessage(error);
      }
    }
    if (!target.queue.length) {
      live.open.delete(target);
    }
    if (active()) {
      renderLive();
    }
  }

  async function retryUnsaved() {
    const targets = [...live.blocked];
    live.blocked.clear();
    live.error = "";
    renderLive();
    for (const target of targets) {
      target.saving = target.saving.then(() => drainSpoken(target));
      await target.saving;
    }
  }

  // Speech results update one record in place; the document keeps its scroll
  // and the user's selection unless a new mark has to be drawn.
  function applyAnnotation(annotation) {
    if (!active() || !state.review || annotation.documentId !== state.documentId) {
      return;
    }
    writeVersion++;
    el("verdict-ack").checked = false;
    const list = state.review.annotations || (state.review.annotations = []);
    const index = list.findIndex((entry) => entry.id === annotation.id);
    const previous = index < 0 ? null : list[index];
    if (index < 0) {
      list.push(annotation);
    } else {
      list[index] = annotation;
    }
    if (!previous || previous.tool !== annotation.tool) {
      renderDocText();
    } else {
      each(root.querySelectorAll('mark[data-annotation-id="' + annotation.id + '"]'), (mark) => {
        mark.title = markTitle(annotation);
      });
    }
    renderRemarks();
  }

  function showInterim(target, text) {
    target.interim = text;
    live.interim = text;
    live.captions.add(target);
    if (active() && target.documentId === state.documentId) {
      decorateLive();
    }
    renderLive();
  }

  function decorateLive() {
    const current = live.target && live.target.documentId === state.documentId ? live.target : null;
    const targets = new Set(
      [current, ...live.captions].filter(
        (target) => target && target.documentId === state.documentId,
      ),
    );
    each(root.querySelectorAll("mark[data-target], mark[data-live]"), function (mark) {
      mark.removeAttribute("data-target");
      mark.removeAttribute("data-live");
      mark.removeAttribute("data-caption");
    });
    each(root.querySelectorAll(".pdf-live-caption"), (caption) => caption.remove());
    each(root.querySelectorAll(".remark"), function (card) {
      card.removeAttribute("data-target");
      const interim = card.querySelector(".remark-interim");
      if (interim) {
        interim.hidden = true;
      }
    });
    for (const target of targets) {
      if (!target.annotationId) {
        continue;
      }
      const marks = root.querySelectorAll('mark[data-annotation-id="' + target.annotationId + '"]');
      const card = findCard(target.annotationId);
      if (target === current) {
        each(marks, (mark) => mark.setAttribute("data-target", ""));
        card?.setAttribute("data-target", "true");
      }
      if (target.interim) {
        const text = clip(target.interim, 240);
        each(marks, (mark) => mark.setAttribute("data-live", text));
        const first = Array.from(marks).find((mark) => !mark.closest("[hidden]"));
        const page = first?.closest(".pdf-page");
        if (page) {
          const caption = document.createElement("span");
          caption.className = "pdf-live-caption";
          caption.dataset.caption = text;
          const box = first.getBoundingClientRect();
          const frame = page.getBoundingClientRect();
          caption.style.left =
            Math.max(0, Math.min(box.left - frame.left, frame.width * 0.25)) + "px";
          caption.style.top = box.bottom - frame.top + "px";
          page.appendChild(caption);
        } else if (first) {
          first.dataset.caption = text;
        }
        const interim = card?.querySelector(".remark-interim");
        if (interim) {
          interim.textContent = target.interim;
          interim.hidden = false;
        }
      }
    }
  }

  function showLevel(level) {
    if (!active()) {
      return;
    }
    each(root.querySelectorAll(".live-meter i"), function (bar, index) {
      bar.style.height =
        Math.max(3, Math.round(14 * Math.min(1, level * (1.6 - index * 0.25)))) + "px";
    });
  }

  function renderLive() {
    const bar = el("live-bar");
    if (!bar || !active()) {
      return;
    }
    updateRevisionControls();
    const usable = Boolean(speech) && canWrite && Boolean(state.review) && !waiting && !writing;
    const hasText = Boolean(
      state.review && typeof state.review.text === "string" && state.review.text,
    );
    const listening = live.phase === "listening" || live.phase === "starting";
    bar.dataset.mode = live.mode;
    bar.dataset.phase = live.phase;
    const toggle = el("live-toggle");
    toggle.setAttribute("aria-pressed", live.mode === "live" ? "true" : "false");
    toggle.disabled = live.mode !== "live" && !usable;
    slot("live-toggle-label").textContent =
      live.mode === "live" ? "Stop live review" : "Start live review";
    const mark = el("mark-toggle");
    mark.setAttribute("aria-pressed", live.mode === "mark" ? "true" : "false");
    mark.disabled = live.mode !== "mark" && (!usable || !hasText);
    const reason = !speech
      ? "Live speech runs in the OpenReview tab of the Control UI."
      : !canWrite
        ? "This connection is read-only, so speech stays off."
        : "";
    toggle.title = reason;
    mark.title = reason || (hasText ? "" : "Mark & speak needs a text preview to select from.");
    slot("live-state").textContent =
      reason ||
      (live.phase === "starting"
        ? "Starting the microphone…"
        : live.phase === "listening"
          ? "Listening"
          : live.phase === "saving"
            ? "Saving what you said…"
            : live.mode === "mark"
              ? "Armed: select text, then speak"
              : "Microphone off");
    const target = live.target && live.target.documentId === state.documentId ? live.target : null;
    const showTarget = Boolean(target) && (live.mode === "live" || listening);
    show(slot("live-target"), showTarget);
    if (showTarget) {
      slot("live-target-label").textContent =
        target.kind === "general"
          ? "To general notes"
          : "To \u201c" + clip(target.anchor.quote.replace(/\s+/gu, " ").trim(), 60) + "\u201d";
    }
    show(el("live-general"), live.mode === "live" && Boolean(target) && target.kind === "passage");
    const interim = slot("live-interim");
    interim.textContent = live.interim;
    show(interim, Boolean(live.interim) && live.phase !== "idle");
    const failure = slot("live-error");
    failure.querySelector(".error-text").textContent = live.error;
    show(failure, Boolean(live.error));
    show(el("live-retry"), live.blocked.size > 0);
  }

  async function startLive() {
    if (!speech || !canWrite || !state.review) {
      return;
    }
    if (live.mode === "mark") {
      stopSpeech();
    }
    live.mode = "live";
    live.error = "";
    live.general = null;
    const anchor = currentPassage();
    live.target = anchor ? passageTarget(anchor) : generalTarget();
    renderLive();
    decorateLive();
    await speech.start(live.target);
  }

  function armMark() {
    if (!speech || !canWrite || !state.review) {
      return;
    }
    if (live.mode === "live") {
      stopSpeech();
    }
    live.mode = "mark";
    live.error = "";
    renderLive();
  }

  // Mark & speak: the pause saved the remark; release the microphone and stay armed.
  async function finishMarkCapture() {
    const previous = live.target;
    live.target = null;
    discardIfSilent(previous);
    renderLive();
    decorateLive();
    await speech.stop();
  }

  // Releases the microphone now; captured speech still saves to its own target.
  function stopSpeech() {
    const previous = live.target;
    live.mode = "manual";
    live.target = null;
    discardIfSilent(previous);
    live.general = null;
    live.interim = "";
    if (speech) {
      void speech.stop();
    }
    renderLive();
    decorateLive();
  }

  function retargetGeneral() {
    if (live.mode !== "live" || !speech) {
      return;
    }
    const previous = live.target;
    live.target = generalTarget();
    discardIfSilent(previous);
    speech.retarget(live.target);
    renderLive();
    decorateLive();
  }

  // A settled selection in the document moves where new speech goes.
  function followSelection(pointer) {
    if (live.mode === "manual" || !speech || !state.review || !active()) {
      return;
    }
    const anchor = currentPassage();
    if (!anchor) {
      if (pointer && live.mode === "live") {
        retargetGeneral();
      }
      return;
    }
    const current = live.target;
    if (
      current &&
      current.kind === "passage" &&
      current.anchor.start === anchor.start &&
      current.anchor.end === anchor.end
    ) {
      return;
    }
    live.target = passageTarget(anchor);
    discardIfSilent(current);
    renderLive();
    decorateLive();
    void speech.start(live.target);
  }

  function updateControls() {
    const disabled = !canWrite || writing;
    el("ingest-submit").disabled = disabled;
    el("ingest-path").disabled = disabled;
    for (const control of root.querySelectorAll(
      ".pane-editor button:not(#toggle-bottom,[data-info],[data-action],[data-speech],[data-view],[data-page-retry],[data-lifecycle]), .pane-remarks button:not([data-info],[data-action]), .pane-editor input:not([data-lifecycle]), .pane-remarks input, textarea, select",
    )) {
      control.disabled =
        disabled ||
        Boolean(waiting) ||
        !state.review ||
        (control.dataset.triage &&
          control.dataset.triage !== "edited" &&
          control.getAttribute("aria-pressed") === "true");
    }
    updateEditControls();
    renderLive();
    renderPreannotation();
    if (state.review) {
      renderDecision();
    }
    renderBulk();
    syncTouchBar();
  }

  let activeInfo = null;
  function openInfo(button) {
    const text = INFO[button.dataset.info];
    if (!text) {
      return;
    }
    const popover = el("info-popover");
    popover.textContent = text;
    show(popover, true);
    const rect = button.getBoundingClientRect();
    const width = popover.offsetWidth;
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
    let top = rect.bottom + 6;
    if (top + popover.offsetHeight > window.innerHeight - 8) {
      top = Math.max(8, rect.top - popover.offsetHeight - 6);
    }
    placeFixed(popover, left, top);
    if (activeInfo && activeInfo !== button) {
      activeInfo.setAttribute("aria-expanded", "false");
    }
    activeInfo = button;
    button.setAttribute("aria-expanded", "true");
  }
  function closeInfo() {
    if (!activeInfo) {
      return;
    }
    activeInfo.setAttribute("aria-expanded", "false");
    activeInfo = null;
    show(el("info-popover"), false);
  }
  function bindInfoButtons() {
    each(root.querySelectorAll("[data-info]"), function (button) {
      button.setAttribute("aria-expanded", "false");
      // A tap sends enter, focus and click: only the click may toggle.
      on(button, "mouseenter", function () {
        if (!touching) {
          openInfo(button);
        }
      });
      on(button, "mouseleave", function () {
        if (root.activeElement !== button) {
          closeInfo();
        }
      });
      on(button, "focus", function () {
        if (!touching) {
          openInfo(button);
        }
      });
      on(button, "blur", function () {
        closeInfo();
      });
      on(button, "click", function (event) {
        event.preventDefault();
        if (activeInfo === button) {
          closeInfo();
          button.focus();
        } else {
          openInfo(button);
        }
      });
    });
  }

  function bindStaticHandlers() {
    each(root.querySelectorAll("[data-tool]"), function (button) {
      on(button, "click", function () {
        chooseTool(button.dataset.tool);
      });
    });
    for (const pane of [el("doc"), el("pages")]) {
      on(pane, "click", clickMark);
    }
    on(el("delete-selected"), "click", () => deleteRemarks([...state.selected]));
    on(el("undo"), "click", () => stepHistory("undo"));
    on(el("redo"), "click", () => stepHistory("redo"));
    on(root, "keydown", editKeys);
    each(root.querySelectorAll("[data-view]"), function (button) {
      on(button, "click", function () {
        if (!state.review || state.view === button.dataset.view) {
          return;
        }
        state.view = button.dataset.view;
        dropSelection();
        show(slot("selection"), false);
        renderDocText();
      });
    });
    for (const pane of [el("doc"), el("pages")]) {
      on(pane, "pointerup", function () {
        captureSelection();
        followSelection(true);
      });
      // Keyboard selections settle before they move the target.
      on(pane, "keyup", function () {
        captureSelection();
        window.clearTimeout(settle);
        settle = window.setTimeout(() => followSelection(false), 400);
      });
    }
    on(el("live-toggle"), "click", function () {
      if (live.mode === "live") {
        stopSpeech();
      } else {
        void startLive();
      }
    });
    on(el("mark-toggle"), "click", function () {
      if (live.mode === "mark") {
        stopSpeech();
      } else {
        armMark();
      }
    });
    on(el("live-general"), "click", () => {
      // An explicit choice wins over a selection that is still settling.
      window.clearTimeout(settle);
      retargetGeneral();
    });
    on(el("live-retry"), "click", () => void retryUnsaved());
    on(el("annotate"), "click", annotate);
    on(el("writeback"), "click", writeBack);
    on(el("revise"), "click", () => startRevision(false));
    on(el("preannotate"), "click", generateSuggestions);
    on(el("stop-waiting"), "click", () => {
      stopWaiting();
      updateControls();
      status("Auto-refresh stopped. The agent may still be working in the dock.");
    });
    on(el("refresh-review"), "click", () => refreshReview());
    on(el("documents-refresh"), "click", () => loadDocuments());
    on(el("ingest-form"), "submit", function (event) {
      event.preventDefault();
      ingest();
    });
    on(el("verdict-record"), "click", recordVerdict);
    each(root.querySelectorAll("[data-export]"), function (button) {
      on(button, "click", function () {
        exportReview(button.dataset.export);
      });
    });
    each(root.querySelectorAll(".decisions button"), function (button) {
      on(button, "click", function () {
        state.verdictChoice = button.dataset.decision;
        updateVerdictControls();
      });
    });
    each(root.querySelectorAll("[data-action]"), function (button) {
      on(button, "click", function () {
        if (button.dataset.action === "documents-retry") {
          void loadDocuments();
        }
        if (
          button.dataset.action === "review-retry" ||
          button.dataset.action === "remarks-retry" ||
          button.dataset.action === "verdict-retry"
        ) {
          if (state.documentId) {
            void loadReview(state.documentId);
          }
        }
      });
    });
    bindInfoButtons();
    on(root, "keydown", function (event) {
      if (event.key !== "Escape") {
        return;
      }
      if (activeInfo) {
        closeInfo();
        return;
      }
      if (closeMenu() || closeDecisionMenu()) {
        return;
      }
      if (state.editingId) {
        closeEditForm(state.editingId);
        return;
      }
      clearSelection();
    });
  }

  function localizeControls() {
    const selectTool = root.querySelector('[data-tool="select"]');
    if (selectTool) {
      selectTool.querySelector("span").textContent = t("select");
      selectTool.title = t("selectTip");
      selectTool.setAttribute("aria-keyshortcuts", "V");
    }
    for (const [tool, key] of Object.entries(TOOL_KEYS)) {
      const button = root.querySelector('[data-tool="' + tool + '"]');
      if (button && tool !== "select") {
        button.title = t("toolTip", { label: button.textContent.trim(), key });
        button.setAttribute("aria-keyshortcuts", key);
      }
    }
    el("ctx-menu").setAttribute("aria-label", t("menu"));
    el("touch-bar").setAttribute("aria-label", t("menu"));
    for (const [id, key] of [
      ["touch-mark", "menuHighlight"],
      ["touch-comment", "touchComment"],
      ["touch-edit", "edit"],
      ["touch-delete", "deleteOne"],
      ["touch-more", "touchMore"],
      ["pdf-zoom", "zoomPage"],
    ]) {
      el(id).textContent = t(key);
    }
    el("touch-close").setAttribute("aria-label", t("touchClose"));
    const remove = el("delete-selected");
    remove.querySelector("span").textContent = t("deleteSelected");
    remove.title = t("deleteTip");
    el("undo").title = shortcutTip(t("undoTip"));
    el("undo").setAttribute("aria-label", t("undo"));
    el("redo").title = shortcutTip(t("redoTip"));
    el("redo").setAttribute("aria-label", t("redo"));
  }

  localizeControls();
  bindStaticHandlers();
  bindDecisionHandlers();
  bindMenu();
  bindTouch();
  updateControls();
  void loadDocuments();
  scheduleSync();
  return {
    select,
    setWritable(value) {
      if (active() && canWrite !== value) {
        canWrite = value;
        if (!value) {
          stopSpeech();
        }
        updateControls();
      }
    },
    dispose() {
      window.clearTimeout(syncTimer);
      window.clearTimeout(settle);
      window.clearTimeout(touchRead);
      stopWaiting();
      stopPrePoll();
      speech?.dispose();
      disposePages();
      listeners.abort();
      window.clearTimeout(state.statusTimer);
      root.replaceChildren();
    },
  };
}
