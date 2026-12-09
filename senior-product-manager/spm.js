// spm.js — Senior Product Manager fit page only.
// 1. Counts rows by status so the legend never drifts from the table.
// 2. Adds screen-reader text for each traffic light (the emoji is CSS-only).
// 3. Keeps <title> in the active language (i18n.js fires "langchange").
(function () {
  var LABELS = {
    en: { yes: "Yes: ", partial: "Partly: ", no: "Not yet: ", title: "Antonio Osuna — Senior Product Manager fit" },
    es: { yes: "Sí: ", partial: "En parte: ", no: "Todavía no: ", title: "Antonio Osuna — Encaje Senior Product Manager" }
  };

  function lang() {
    return document.documentElement.getAttribute("lang") === "es" ? "es" : "en";
  }

  function render() {
    var l = LABELS[lang()];
    var counts = { yes: 0, partial: 0, no: 0 };

    document.querySelectorAll(".fit-row").forEach(function (row) {
      var status = row.getAttribute("data-status");
      if (counts[status] !== undefined) counts[status]++;

      var ask = row.querySelector(".fit-ask");
      var sr = ask.querySelector(".sr-only");
      if (!sr) {
        sr = document.createElement("span");
        sr.className = "sr-only";
        ask.insertBefore(sr, ask.firstChild);
      }
      sr.textContent = l[status] || "";
    });

    Object.keys(counts).forEach(function (key) {
      var el = document.querySelector('[data-count="' + key + '"]');
      if (el) el.textContent = counts[key];
    });

    document.title = l.title;
  }

  document.addEventListener("DOMContentLoaded", render);
  window.addEventListener("langchange", render);
})();
