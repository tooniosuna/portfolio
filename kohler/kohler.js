// ==========================================================================
// kohler.js — page-only behavior for the hidden Kohler page.
// Handles: smooth scroll to Questions, and the notes fields (auto-grow,
// localStorage persistence).
// ==========================================================================

document.addEventListener("DOMContentLoaded", function () {
  var prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ------------------------------------------------------------------
  // Smooth scroll to Questions
  // ------------------------------------------------------------------
  var questionsBtn = document.getElementById("questionsNavBtn");
  var questionsSection = document.getElementById("questions-for-you");

  if (questionsBtn && questionsSection) {
    questionsBtn.addEventListener("click", function (event) {
      event.preventDefault();
      questionsSection.scrollIntoView({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "start"
      });
    });
  }

  // ------------------------------------------------------------------
  // Notes: auto-grow + localStorage persistence (debounced) + saved-state
  // markers.
  // ------------------------------------------------------------------
  var STORAGE_PREFIX = "kohlerNotes:";
  var MAX_NOTE_HEIGHT = 220;
  var SAVE_DEBOUNCE_MS = 400;
  var saveTimers = {};

  function storageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (e) {
      /* ignore — storage may be unavailable (private browsing, quota, etc.) */
    }
  }

  function collapseTextarea(textarea) {
    textarea.style.overflowY = "hidden";
    textarea.style.height = "";
  }

  function expandTextarea(textarea) {
    textarea.style.overflowY = "auto";
    textarea.style.height = "auto";
    var newHeight = Math.min(textarea.scrollHeight, MAX_NOTE_HEIGHT);
    textarea.style.height = newHeight + "px";
  }

  function updateHasNotesMarker(qid, value) {
    var card = document.querySelector('.kh-q-card[data-card="' + qid + '"]');
    if (!card) return;
    if (value && value.trim().length > 0) {
      card.classList.add("has-notes");
    } else {
      card.classList.remove("has-notes");
    }
  }

  function showSavedIndicator(qid) {
    var card = document.querySelector('.kh-q-card[data-card="' + qid + '"]');
    if (!card) return;
    var indicator = card.querySelector(".kh-note-saved");
    if (!indicator) return;
    indicator.textContent = "Saved";
    indicator.classList.add("is-visible");
    clearTimeout(indicator._hideTimer);
    indicator._hideTimer = setTimeout(function () {
      indicator.classList.remove("is-visible");
    }, 1500);
  }

  function debounceSave(qid, value) {
    if (saveTimers[qid]) {
      clearTimeout(saveTimers[qid]);
    }
    saveTimers[qid] = setTimeout(function () {
      storageSet(STORAGE_PREFIX + qid, value);
      showSavedIndicator(qid);
    }, SAVE_DEBOUNCE_MS);
  }

  var noteInputs = document.querySelectorAll(".kh-note-input");

  noteInputs.forEach(function (textarea) {
    var qid = textarea.dataset.qid;
    var saved = storageGet(STORAGE_PREFIX + qid);

    if (saved !== null) {
      textarea.value = saved;
      updateHasNotesMarker(qid, saved);
    }

    collapseTextarea(textarea);

    textarea.addEventListener("focus", function () {
      expandTextarea(textarea);
    });

    textarea.addEventListener("input", function () {
      expandTextarea(textarea);
      updateHasNotesMarker(qid, textarea.value);
      debounceSave(qid, textarea.value);
    });

    textarea.addEventListener("blur", function () {
      collapseTextarea(textarea);
    });
  });
});
