// ==========================================================================
// moffin.js
// Hidden case-study demo. One workbook upload unlocks four tabs: API Trends
// (tables + charts rebuilt from Consumo_API), Support Tickets, CS Notes, and
// Contract Context. Everything lives in memory only — nothing is uploaded
// anywhere, all parsing happens in the browser via SheetJS, and reloading
// the page always goes back to the upload prompt.
//
// Depends on (loaded before this file, see index.html):
//   - xlsx.full.min.js (SheetJS)         -> window.XLSX
//   - chart.umd.min.js (Chart.js)        -> window.Chart
//   - dataTable.js (this repo's reusable table, shared with the Reporting
//     demo) -> window.RptDataTable / window.RptDownloadCsv
// ==========================================================================

(function () {
  "use strict";

  // ------------------------------------------------------------------------
  // MONTH-LABEL PARSING
  // The uploaded workbook's "Semana (inicio)" column has no year and mixes
  // Spanish and English 3-letter month abbreviations in the same column
  // (this file's "Apr" sitting next to "Mar"/"May" is the real example that
  // prompted this). Consumo_API's "Fecha real" column is deliberately not
  // part of the upload — this is what rebuilds it.
  // ------------------------------------------------------------------------
  var MONTH_MAP = {
    ene: 1, jan: 1,
    feb: 2,
    mar: 3,
    abr: 4, apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    ago: 8, aug: 8,
    sep: 9, sept: 9, set: 9,
    oct: 10,
    nov: 11,
    dic: 12, dec: 12
  };

  function stripAccents(str) {
    return str.normalize("NFD").replace(/[̀-ͯ]/g, "");
  }

  // "16-Feb", "16/feb", "16 FEB", " 6-Abr " -> { day, month } (month 1-12).
  // Returns null for anything it can't confidently parse — callers treat
  // that as "couldn't compute a date for this row" rather than guessing.
  function parseWeekLabelParts(label) {
    if (label == null) return null;
    var cleaned = stripAccents(String(label).trim().toLowerCase());
    var match = cleaned.match(/^(\d{1,2})[\s\-\/](\w+)$/);
    if (!match) return null;
    var day = parseInt(match[1], 10);
    var month = MONTH_MAP[match[2].slice(0, 3)] || MONTH_MAP[match[2].slice(0, 4)];
    if (!month || !day || day < 1 || day > 31) return null;
    return { day: day, month: month };
  }

  // Assigns a real ISO date ("YYYY-MM-DD") to each row of a SINGLE
  // account's weeks, given IN THEIR ORIGINAL SHEET ORDER (this workbook
  // lists each account's weeks chronologically, one block per account).
  // Starts at anchorYear and rolls the year forward whenever a row's month
  // is earlier than the previous row's month for that account — the one
  // case that actually matters here is a December -> January wrap; it
  // never fires on data that stays within a single year.
  function assignRealDatesForAccount(weekLabels, anchorYear) {
    var year = anchorYear;
    var prevMonth = null;
    return weekLabels.map(function (label) {
      var parts = parseWeekLabelParts(label);
      if (!parts) return null;
      if (prevMonth !== null && parts.month < prevMonth) year += 1;
      prevMonth = parts.month;
      var mm = String(parts.month).padStart(2, "0");
      var dd = String(parts.day).padStart(2, "0");
      return year + "-" + mm + "-" + dd;
    });
  }

  // Flat resolution against a single shared anchor year, no rollover —
  // used for Tickets/Notas, whose rows are NOT grouped per account (mixed
  // chronological order across accounts), so the rollover heuristic above
  // isn't safe to apply there. Fine as long as that sheet's date range
  // doesn't itself cross a year boundary.
  function resolveFlatDate(label, anchorYear) {
    var parts = parseWeekLabelParts(label);
    if (!parts) return null;
    var mm = String(parts.month).padStart(2, "0");
    var dd = String(parts.day).padStart(2, "0");
    return anchorYear + "-" + mm + "-" + dd;
  }

  // ------------------------------------------------------------------------
  // STATE
  // ------------------------------------------------------------------------
  var data = null; // populated by parseWorkbook()
  var state = { selectedAccounts: [] }; // applied filter
  var pendingAccounts = null; // working copy inside the open flyout
  var activeTab = "apiTrends";
  var chartInstances = {}; // metricKey -> Chart.js instance

  var ACCOUNT_COLORS = ["#2f6fed", "#0f9d78", "#c9791b", "#a5309c", "#0891b2", "#be185d"];

  var METRICS = [
    { key: "total", sourceKey: "totalConsultas", label: "Total de Consultas" },
    { key: "credito", sourceKey: "reporteCredito", label: "Reporte de Crédito" },
    { key: "verificacion", sourceKey: "verificacionIdentidad", label: "Verificación de Identidad" },
    { key: "score", sourceKey: "score", label: "Score" }
  ];

  // ------------------------------------------------------------------------
  // DOM REFERENCES
  // ------------------------------------------------------------------------
  var uploadGate = document.getElementById("uploadGate");
  var uploadInput = document.getElementById("uploadInput");
  var uploadDropzone = document.getElementById("uploadDropzone");
  var uploadError = document.getElementById("uploadError");
  var uploadStatus = document.getElementById("uploadStatus");
  var appShell = document.getElementById("appShell");
  var changeFileBtn = document.getElementById("changeFileBtn");
  var loadedFileName = document.getElementById("loadedFileName");

  var filterBar = document.getElementById("filterBar");
  var filterSummaryBtn = document.getElementById("filterSummaryBtn");
  var filterSummaryText = document.getElementById("filterSummaryText");
  var filterFlyout = document.getElementById("filterFlyout");
  var filterCloseBtn = document.getElementById("filterCloseBtn");
  var accountList = document.getElementById("accountList");
  var accountSelectAllBtn = document.getElementById("accountSelectAllBtn");
  var accountApplyBtn = document.getElementById("accountApplyBtn");
  var accountResetBtn = document.getElementById("accountResetBtn");
  var accountError = document.getElementById("accountError");

  var tabButtons = document.querySelectorAll(".mf-tab-btn");
  var tabPanels = document.querySelectorAll(".mf-tab-panel");

  var exportBtn = document.getElementById("exportTrendsBtn");
  var apiTrendsHost = document.getElementById("apiTrendsHost");
  var ticketsHost = document.getElementById("ticketsHost");
  var notesHost = document.getElementById("notesHost");
  var contractHost = document.getElementById("contractHost");

  if (!uploadGate) return; // safety net if markup isn't present

  // ------------------------------------------------------------------------
  // SHEET HELPERS
  // ------------------------------------------------------------------------
  // Reads a sheet as an array-of-arrays and finds the header row by
  // scanning for a row whose first cell matches one of the candidate
  // header labels (case-insensitive) — tolerates title rows and blank
  // spacer rows above the real header without hardcoding a row number.
  function sheetRows(workbook, sheetName) {
    var sheet = workbook.Sheets[sheetName];
    if (!sheet) return null;
    return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
  }

  function findHeaderRowIndex(rows, firstColumnCandidates) {
    for (var i = 0; i < Math.min(rows.length, 15); i++) {
      var cell = rows[i] && rows[i][0];
      if (cell == null) continue;
      var normalized = String(cell).trim().toLowerCase();
      if (firstColumnCandidates.indexOf(normalized) !== -1) return i;
    }
    return -1;
  }

  // Maps a header row's cell text to canonical field keys via a synonym
  // table, so minor header wording/casing differences don't break parsing.
  function mapHeaders(headerRow, synonyms) {
    var map = {}; // columnIndex -> canonical key
    headerRow.forEach(function (cell, idx) {
      if (cell == null) return;
      var normalized = String(cell).trim().toLowerCase();
      Object.keys(synonyms).forEach(function (key) {
        if (synonyms[key].indexOf(normalized) !== -1) map[idx] = key;
      });
    });
    return map;
  }

  function rowsAfterHeader(rows, headerIdx, headerMap) {
    var out = [];
    for (var i = headerIdx + 1; i < rows.length; i++) {
      var row = rows[i];
      if (!row || row[0] == null) continue; // blank row = end of this block
      var obj = {};
      Object.keys(headerMap).forEach(function (idx) {
        obj[headerMap[idx]] = row[idx];
      });
      out.push(obj);
    }
    return out;
  }

  // ------------------------------------------------------------------------
  // PARSE: Consumo_API (usage data + the rebuilt Fecha real)
  // ------------------------------------------------------------------------
  function parseConsumoApi(workbook, anchorYear) {
    var rows = sheetRows(workbook, "Consumo_API");
    if (!rows) return null;

    var headerIdx = findHeaderRowIndex(rows, ["cuenta"]);
    if (headerIdx === -1) return null;

    var synonyms = {
      cuenta: ["cuenta"],
      semana: ["semana (inicio)", "semana"],
      reporteCredito: ["consultas reporte de crédito", "consultas reporte de credito"],
      verificacionIdentidad: ["consultas verificación de identidad", "consultas verificacion de identidad"],
      score: ["consultas score"],
      totalConsultas: ["total consultas"],
      contacto: ["contacto principal del cliente esa semana", "contacto"]
    };
    var headerMap = mapHeaders(rows[headerIdx], synonyms);
    var parsed = rowsAfterHeader(rows, headerIdx, headerMap);

    // Group by account, preserving original order, then assign real dates
    // per account (chronological rollover heuristic — see assignRealDatesForAccount).
    var byAccount = {};
    var accountOrder = [];
    parsed.forEach(function (r) {
      var acc = r.cuenta;
      if (acc == null) return;
      if (!byAccount[acc]) {
        byAccount[acc] = [];
        accountOrder.push(acc);
      }
      byAccount[acc].push(r);
    });

    var skippedCount = 0;
    var out = [];
    accountOrder.forEach(function (acc) {
      var accRows = byAccount[acc];
      var labels = accRows.map(function (r) { return r.semana; });
      var dates = assignRealDatesForAccount(labels, anchorYear);
      accRows.forEach(function (r, idx) {
        var fechaReal = dates[idx];
        if (!fechaReal) skippedCount += 1;
        out.push({
          cuenta: r.cuenta,
          semana: r.semana,
          fechaReal: fechaReal,
          reporteCredito: numOrNull(r.reporteCredito),
          verificacionIdentidad: numOrNull(r.verificacionIdentidad),
          score: numOrNull(r.score),
          totalConsultas: numOrNull(r.totalConsultas),
          contacto: r.contacto || ""
        });
      });
    });

    return { rows: out, accountOrder: accountOrder, skippedCount: skippedCount };
  }

  function numOrNull(v) {
    if (v == null || v === "") return null;
    var n = Number(v);
    return isNaN(n) ? null : n;
  }

  // ------------------------------------------------------------------------
  // PARSE: Tickets_Soporte, Notas_CS, Contexto_Contrato
  // ------------------------------------------------------------------------
  function parseTickets(workbook, anchorYear) {
    var rows = sheetRows(workbook, "Tickets_Soporte");
    if (!rows) return [];
    var headerIdx = findHeaderRowIndex(rows, ["fecha"]);
    if (headerIdx === -1) return [];
    var synonyms = {
      fecha: ["fecha"],
      cuenta: ["cuenta"],
      solicitante: ["solicitante"],
      categoria: ["categoría", "categoria"],
      descripcion: ["descripción breve", "descripcion breve"],
      resolucionHrs: ["tiempo de resolución (hrs)", "tiempo de resolucion (hrs)"],
      satisfaccion: ["satisfacción (1-5)", "satisfaccion (1-5)"]
    };
    var headerMap = mapHeaders(rows[headerIdx], synonyms);
    var parsed = rowsAfterHeader(rows, headerIdx, headerMap);
    return parsed.map(function (r) {
      return {
        fecha: resolveFlatDate(r.fecha, anchorYear) || String(r.fecha || ""),
        cuenta: r.cuenta,
        solicitante: r.solicitante,
        categoria: r.categoria,
        descripcion: r.descripcion,
        resolucionHrs: numOrNull(r.resolucionHrs),
        satisfaccion: numOrNull(r.satisfaccion)
      };
    });
  }

  function parseNotas(workbook, anchorYear) {
    var rows = sheetRows(workbook, "Notas_CS");
    if (!rows) return [];
    var headerIdx = findHeaderRowIndex(rows, ["fecha"]);
    if (headerIdx === -1) return [];
    var synonyms = { fecha: ["fecha"], cuenta: ["cuenta"], nota: ["nota"] };
    var headerMap = mapHeaders(rows[headerIdx], synonyms);
    var parsed = rowsAfterHeader(rows, headerIdx, headerMap);
    return parsed.map(function (r) {
      return {
        fecha: resolveFlatDate(r.fecha, anchorYear) || String(r.fecha || ""),
        cuenta: r.cuenta,
        nota: r.nota
      };
    });
  }

  function parseContexto(workbook) {
    var rows = sheetRows(workbook, "Contexto_Contrato");
    if (!rows) return [];
    var headerIdx = findHeaderRowIndex(rows, ["cuenta"]);
    if (headerIdx === -1) return [];
    var synonyms = {
      cuenta: ["cuenta"],
      queHace: ["qué hace", "que hace"],
      antiguedad: ["antigüedad como cliente", "antiguedad como cliente"],
      renovacion: ["fecha de renovación", "fecha de renovacion"],
      montoAnual: ["monto anual (mxn)", "monto anual"]
    };
    var headerMap = mapHeaders(rows[headerIdx], synonyms);
    return rowsAfterHeader(rows, headerIdx, headerMap);
  }

  // ------------------------------------------------------------------------
  // UPLOAD HANDLING
  // ------------------------------------------------------------------------
  function showUploadError(message) {
    uploadError.textContent = message;
    uploadError.hidden = false;
  }

  function clearUploadError() {
    uploadError.hidden = true;
    uploadError.textContent = "";
  }

  // Every table/chart instance below is created lazily on first render and
  // then just refreshed in place (so search/sort/scroll position survive a
  // filter change). That shortcut breaks across a re-upload: if a tab's
  // host gets its innerHTML replaced by an empty-state message (e.g. this
  // file has no Tickets_Soporte data) the old dataTable instance's element
  // references go stale, and a later refresh() would quietly update
  // detached nodes nobody can see. Called before parsing a newly uploaded
  // file so every tab rebuilds its instance from scratch.
  function resetTableAndChartInstances() {
    ticketsTableInstance = null;
    notesTableInstance = null;
    Object.keys(chartInstances).forEach(function (key) {
      chartInstances[key].destroy();
    });
    chartInstances = {};
  }

  function handleFile(file) {
    clearUploadError();
    if (!file) return;
    var isExcel = /\.(xlsx|xls)$/i.test(file.name);
    if (!isExcel) {
      showUploadError("That doesn’t look like an Excel file. Upload the .xlsx usage-data workbook.");
      return;
    }

    uploadStatus.hidden = false;
    uploadStatus.textContent = "Reading " + file.name + "…";

    var reader = new FileReader();
    reader.onerror = function () {
      showUploadError("Couldn’t read that file. Try again, or re-export it from Excel.");
      uploadStatus.hidden = true;
    };
    reader.onload = function (e) {
      var workbook;
      try {
        workbook = XLSX.read(e.target.result, { type: "array", cellDates: true });
      } catch (err) {
        showUploadError("Couldn’t open that file as an Excel workbook. Try re-exporting it and uploading again.");
        uploadStatus.hidden = true;
        return;
      }

      var anchorYear = new Date().getFullYear();
      var consumo = parseConsumoApi(workbook, anchorYear);

      if (!consumo || consumo.rows.length === 0) {
        showUploadError("Couldn’t find a “Consumo_API” sheet with usage data in this file. Upload the usage-data workbook to continue.");
        uploadStatus.hidden = true;
        return;
      }

      var tickets = parseTickets(workbook, anchorYear);
      var notas = parseNotas(workbook, anchorYear);
      var contexto = parseContexto(workbook);

      // Account list: Consumo_API's own account order first (this is the
      // sheet that's always present), then any accounts that only show up
      // elsewhere, appended in the order they're first seen.
      var accountOrder = consumo.accountOrder.slice();
      [tickets, notas, contexto].forEach(function (list) {
        list.forEach(function (r) {
          if (r.cuenta && accountOrder.indexOf(r.cuenta) === -1) accountOrder.push(r.cuenta);
        });
      });

      resetTableAndChartInstances();

      data = {
        fileName: file.name,
        anchorYear: anchorYear,
        accountOrder: accountOrder,
        consumo: consumo.rows,
        consumoSkipped: consumo.skippedCount,
        tickets: tickets,
        notas: notas,
        contexto: contexto
      };

      state.selectedAccounts = accountOrder.slice();

      uploadStatus.hidden = true;
      onDataLoaded();
    };
    reader.readAsArrayBuffer(file);
  }

  uploadInput.addEventListener("change", function () {
    handleFile(uploadInput.files[0]);
  });

  ["dragenter", "dragover"].forEach(function (evt) {
    uploadDropzone.addEventListener(evt, function (e) {
      e.preventDefault();
      uploadDropzone.classList.add("is-dragover");
    });
  });
  ["dragleave", "drop"].forEach(function (evt) {
    uploadDropzone.addEventListener(evt, function (e) {
      e.preventDefault();
      uploadDropzone.classList.remove("is-dragover");
    });
  });
  uploadDropzone.addEventListener("drop", function (e) {
    var file = e.dataTransfer.files && e.dataTransfer.files[0];
    handleFile(file);
  });
  uploadDropzone.addEventListener("click", function () {
    uploadInput.click();
  });

  changeFileBtn.addEventListener("click", function () {
    data = null;
    uploadInput.value = "";
    appShell.hidden = true;
    filterBar.hidden = true;
    uploadGate.hidden = false;
    clearUploadError();
  });

  function onDataLoaded() {
    uploadGate.hidden = true;
    appShell.hidden = false;
    filterBar.hidden = false;
    loadedFileName.textContent = data.fileName;
    renderAccountFilterChrome();
    renderAll();
  }

  // ------------------------------------------------------------------------
  // ACCOUNT FILTER (global, sticky — same open/close pattern as the
  // Reporting demo's filter flyout, trimmed down to accounts only)
  // ------------------------------------------------------------------------
  function renderAccountFilterChrome() {
    filterSummaryText.textContent = "Accounts (" + state.selectedAccounts.length + ")";
  }

  function renderAccountList() {
    accountList.innerHTML = "";
    data.accountOrder.forEach(function (acc) {
      var item = document.createElement("label");
      item.className = "mf-account-item";
      var checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = pendingAccounts.indexOf(acc) !== -1;
      checkbox.addEventListener("change", function () {
        var idx = pendingAccounts.indexOf(acc);
        if (checkbox.checked && idx === -1) pendingAccounts.push(acc);
        if (!checkbox.checked && idx !== -1) pendingAccounts.splice(idx, 1);
        updateSelectAllLabel();
        validateAccountSelection();
      });
      var name = document.createElement("span");
      name.textContent = acc;
      item.appendChild(checkbox);
      item.appendChild(name);
      accountList.appendChild(item);
    });
    updateSelectAllLabel();
  }

  function updateSelectAllLabel() {
    var allChecked = data.accountOrder.length > 0 && data.accountOrder.every(function (acc) {
      return pendingAccounts.indexOf(acc) !== -1;
    });
    accountSelectAllBtn.textContent = allChecked ? "Unselect all" : "Select all";
  }

  function validateAccountSelection() {
    var valid = pendingAccounts.length > 0;
    accountError.hidden = valid;
    accountApplyBtn.disabled = !valid;
    accountApplyBtn.style.opacity = valid ? "1" : "0.5";
    accountApplyBtn.style.cursor = valid ? "pointer" : "not-allowed";
    return valid;
  }

  function openFilterFlyout() {
    pendingAccounts = state.selectedAccounts.slice();
    renderAccountList();
    validateAccountSelection();
    filterFlyout.classList.add("is-open");
    filterSummaryBtn.setAttribute("aria-expanded", "true");
    document.addEventListener("click", handleFilterOutsideClick, true);
    document.addEventListener("keydown", handleFilterEscape);
  }

  function closeFilterFlyout() {
    filterFlyout.classList.remove("is-open");
    filterSummaryBtn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", handleFilterOutsideClick, true);
    document.removeEventListener("keydown", handleFilterEscape);
  }

  function handleFilterOutsideClick(e) {
    if (!filterFlyout.contains(e.target) && !filterSummaryBtn.contains(e.target)) closeFilterFlyout();
  }
  function handleFilterEscape(e) {
    if (e.key === "Escape") closeFilterFlyout();
  }

  filterSummaryBtn.addEventListener("click", function () {
    if (filterFlyout.classList.contains("is-open")) closeFilterFlyout();
    else openFilterFlyout();
  });
  filterCloseBtn.addEventListener("click", closeFilterFlyout);

  accountSelectAllBtn.addEventListener("click", function () {
    var allChecked = data.accountOrder.length > 0 && data.accountOrder.every(function (acc) {
      return pendingAccounts.indexOf(acc) !== -1;
    });
    pendingAccounts = allChecked ? [] : data.accountOrder.slice();
    renderAccountList();
    validateAccountSelection();
  });

  accountResetBtn.addEventListener("click", function () {
    pendingAccounts = data.accountOrder.slice();
    renderAccountList();
    validateAccountSelection();
  });

  accountApplyBtn.addEventListener("click", function () {
    if (!validateAccountSelection()) return;
    state.selectedAccounts = pendingAccounts.slice();
    renderAccountFilterChrome();
    closeFilterFlyout();
    renderAll();
  });

  // ------------------------------------------------------------------------
  // TABS
  // ------------------------------------------------------------------------
  tabButtons.forEach(function (btn) {
    btn.addEventListener("click", function () {
      activeTab = btn.dataset.tab;
      tabButtons.forEach(function (b) {
        var isActive = b === btn;
        b.classList.toggle("is-active", isActive);
        b.setAttribute("aria-selected", isActive ? "true" : "false");
      });
      tabPanels.forEach(function (panel) {
        panel.hidden = panel.dataset.tabPanel !== activeTab;
      });
    });
  });

  // ------------------------------------------------------------------------
  // RENDER: everything, scoped to state.selectedAccounts
  // ------------------------------------------------------------------------
  function renderAll() {
    renderApiTrends();
    renderTickets();
    renderNotes();
    renderContract();
  }

  function filteredConsumo() {
    return data.consumo.filter(function (r) {
      return state.selectedAccounts.indexOf(r.cuenta) !== -1 && r.fechaReal;
    });
  }

  // rows -> { weeks: [iso...], byWeekThenAccount: { iso: { account: value } } }
  function buildPivot(rows, metricSourceKey) {
    var weeksSet = {};
    var byWeek = {};
    rows.forEach(function (r) {
      weeksSet[r.fechaReal] = true;
      if (!byWeek[r.fechaReal]) byWeek[r.fechaReal] = {};
      byWeek[r.fechaReal][r.cuenta] = r[metricSourceKey];
    });
    var weeks = Object.keys(weeksSet).sort();
    return { weeks: weeks, byWeek: byWeek };
  }

  function renderApiTrends() {
    if (!data) return;
    var rows = filteredConsumo();
    var accounts = data.accountOrder.filter(function (a) { return state.selectedAccounts.indexOf(a) !== -1; });

    apiTrendsHost.innerHTML = "";

    if (data.consumoSkipped > 0) {
      var warn = document.createElement("p");
      warn.className = "mf-inline-warning";
      warn.textContent = data.consumoSkipped + " row(s) in Consumo_API had a week label we couldn’t parse into a date and were left out of the trends below.";
      apiTrendsHost.appendChild(warn);
    }

    if (rows.length === 0) {
      var empty = document.createElement("p");
      empty.className = "mf-empty-state";
      empty.textContent = "No usage data for the selected account(s).";
      apiTrendsHost.appendChild(empty);
      return;
    }

    METRICS.forEach(function (metric) {
      var pivot = buildPivot(rows, metric.sourceKey);
      var block = document.createElement("div");
      block.className = "mf-trend-block";

      var heading = document.createElement("h4");
      heading.textContent = "Trends: " + metric.label;
      block.appendChild(heading);

      var chartWrap = document.createElement("div");
      chartWrap.className = "mf-chart-wrap";
      var canvas = document.createElement("canvas");
      chartWrap.appendChild(canvas);
      block.appendChild(chartWrap);

      var tableWrap = document.createElement("div");
      tableWrap.className = "mf-pivot-table-wrap";
      tableWrap.appendChild(buildPivotTable(pivot, accounts));
      block.appendChild(tableWrap);

      apiTrendsHost.appendChild(block);

      renderStackedAreaChart(canvas, metric.key, metric.label, pivot, accounts);
    });
  }

  function buildPivotTable(pivot, accounts) {
    var table = document.createElement("table");
    table.className = "mf-pivot-table";
    var thead = document.createElement("thead");
    var headRow = document.createElement("tr");
    ["Semana"].concat(accounts, ["Total"]).forEach(function (label, idx) {
      var th = document.createElement("th");
      th.textContent = label;
      // Every column but the first (Semana) holds right-aligned numbers
      // below it — align the header the same way, or the header text sits
      // at the left of a column whose values sit at the right, making the
      // whole table look shifted one column off even though it isn't.
      if (idx > 0) th.className = "is-numeric";
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    var tbody = document.createElement("tbody");
    pivot.weeks.forEach(function (week) {
      var tr = document.createElement("tr");
      var tdWeek = document.createElement("td");
      tdWeek.textContent = week;
      tr.appendChild(tdWeek);

      var rowTotal = 0;
      accounts.forEach(function (acc) {
        var val = pivot.byWeek[week] ? pivot.byWeek[week][acc] : null;
        var td = document.createElement("td");
        td.className = "is-numeric";
        td.textContent = val == null ? "—" : val.toLocaleString("en-US");
        if (val != null) rowTotal += val;
        tr.appendChild(td);
      });

      var totalTd = document.createElement("td");
      totalTd.className = "is-numeric mf-pivot-total-col";
      totalTd.textContent = rowTotal.toLocaleString("en-US");
      tr.appendChild(totalTd);

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  function renderStackedAreaChart(canvas, metricKey, metricLabel, pivot, accounts) {
    if (chartInstances[metricKey]) {
      chartInstances[metricKey].destroy();
      delete chartInstances[metricKey];
    }
    if (typeof window.Chart === "undefined") {
      var notice = document.createElement("p");
      notice.className = "mf-empty-state";
      notice.textContent = "Chart library didn’t load — the table above still has the full numbers.";
      canvas.replaceWith(notice);
      return;
    }

    var datasets = accounts.map(function (acc, idx) {
      var color = ACCOUNT_COLORS[idx % ACCOUNT_COLORS.length];
      return {
        label: acc,
        data: pivot.weeks.map(function (week) {
          var val = pivot.byWeek[week] ? pivot.byWeek[week][acc] : null;
          return val == null ? 0 : val;
        }),
        borderColor: color,
        backgroundColor: color + "4D", // ~30% alpha, matching the source workbook's chart fills
        fill: true,
        tension: 0.25,
        pointRadius: 0
      };
    });

    chartInstances[metricKey] = new window.Chart(canvas.getContext("2d"), {
      type: "line",
      data: { labels: pivot.weeks, datasets: datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          title: { display: false },
          legend: { position: "bottom", labels: { boxWidth: 12, font: { family: "Inter" } } }
        },
        scales: {
          x: { stacked: true, grid: { display: false } },
          y: { stacked: true, beginAtZero: true }
        }
      }
    });
  }

  // ------------------------------------------------------------------------
  // TICKETS TAB (reuses dataTable.js)
  // ------------------------------------------------------------------------
  var ticketsTableInstance = null;

  function renderTickets() {
    if (!data) return;
    var rows = data.tickets.filter(function (r) { return state.selectedAccounts.indexOf(r.cuenta) !== -1; });

    if (data.tickets.length === 0) {
      ticketsHost.innerHTML = '<p class="mf-empty-state">No Tickets_Soporte data found in the uploaded file.</p>';
      return;
    }

    if (ticketsTableInstance) {
      ticketsTableInstance.refresh();
      return;
    }

    ticketsTableInstance = window.RptDataTable({
      container: ticketsHost,
      columns: [
        { key: "fecha", label: "Fecha" },
        { key: "cuenta", label: "Cuenta" },
        { key: "solicitante", label: "Solicitante" },
        { key: "categoria", label: "Categoría" },
        { key: "descripcion", label: "Descripción breve", truncate: true },
        { key: "resolucionHrs", label: "Resolución (hrs)", numeric: true },
        { key: "satisfaccion", label: "Satisfacción (1-5)", numeric: true }
      ],
      getRows: function () {
        return data.tickets.filter(function (r) { return state.selectedAccounts.indexOf(r.cuenta) !== -1; });
      },
      pageSize: 10,
      defaultSortKey: "fecha",
      defaultSortDir: "desc",
      exportFilename: "tickets-soporte"
    });
  }

  // ------------------------------------------------------------------------
  // CS NOTES TAB (reuses dataTable.js, notes column wraps instead of truncating)
  // ------------------------------------------------------------------------
  var notesTableInstance = null;

  function renderNotes() {
    if (!data) return;

    if (data.notas.length === 0) {
      notesHost.innerHTML = '<p class="mf-empty-state">No Notas_CS data found in the uploaded file.</p>';
      return;
    }

    if (notesTableInstance) {
      notesTableInstance.refresh();
      return;
    }

    notesTableInstance = window.RptDataTable({
      container: notesHost,
      columns: [
        { key: "fecha", label: "Fecha" },
        { key: "cuenta", label: "Cuenta" },
        { key: "nota", label: "Nota" }
      ],
      getRows: function () {
        return data.notas.filter(function (r) { return state.selectedAccounts.indexOf(r.cuenta) !== -1; });
      },
      pageSize: 10,
      defaultSortKey: "fecha",
      defaultSortDir: "desc",
      exportFilename: "notas-cs"
    });
    notesHost.classList.add("mf-notes-table");
  }

  // ------------------------------------------------------------------------
  // CONTRACT CONTEXT TAB (fact-sheet cards, not a data table)
  // ------------------------------------------------------------------------
  function renderContract() {
    if (!data) return;
    contractHost.innerHTML = "";

    if (data.contexto.length === 0) {
      contractHost.innerHTML = '<p class="mf-empty-state">No Contexto_Contrato data found in the uploaded file.</p>';
      return;
    }

    var visible = data.contexto.filter(function (r) { return state.selectedAccounts.indexOf(r.cuenta) !== -1; });
    if (visible.length === 0) {
      contractHost.innerHTML = '<p class="mf-empty-state">No contract context for the selected account(s).</p>';
      return;
    }

    var grid = document.createElement("div");
    grid.className = "mf-contract-grid";
    visible.forEach(function (acc) {
      var card = document.createElement("div");
      card.className = "mf-contract-card";
      card.innerHTML =
        "<h4>" + escapeHtml(acc.cuenta) + "</h4>" +
        "<dl>" +
        "<dt>What they do</dt><dd>" + escapeHtml(acc.queHace || "—") + "</dd>" +
        "<dt>Customer since</dt><dd>" + escapeHtml(acc.antiguedad || "—") + "</dd>" +
        "<dt>Renewal date</dt><dd>" + escapeHtml(acc.renovacion || "—") + "</dd>" +
        "<dt>Annual amount (MXN)</dt><dd>" + escapeHtml(acc.montoAnual || "—") + "</dd>" +
        "</dl>";
      grid.appendChild(card);
    });
    contractHost.appendChild(grid);
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ------------------------------------------------------------------------
  // EXPORT: "Download Excel with trends"
  // ------------------------------------------------------------------------
  exportBtn.addEventListener("click", function () {
    if (!data || typeof window.XLSX === "undefined") return;

    var rows = filteredConsumo();
    var accounts = data.accountOrder.filter(function (a) { return state.selectedAccounts.indexOf(a) !== -1; });

    var wb = XLSX.utils.book_new();

    // --- Datos sheet: tidy long-format data with the computed Fecha real ---
    var datosAoa = [
      ["Cuenta", "Semana (inicio)", "Fecha real", "Consultas Reporte de Crédito",
        "Consultas Verificación de Identidad", "Consultas Score", "Total consultas",
        "Contacto principal del cliente esa semana"]
    ];
    rows.forEach(function (r) {
      datosAoa.push([
        r.cuenta, r.semana, r.fechaReal, r.reporteCredito, r.verificacionIdentidad,
        r.score, r.totalConsultas, r.contacto
      ]);
    });
    var datosSheet = XLSX.utils.aoa_to_sheet(datosAoa);
    XLSX.utils.book_append_sheet(wb, datosSheet, "Datos");

    // --- Trends sheet: one reshaped week-by-account table per metric,
    // stacked with a title row above each — same shape as the source
    // workbook's "API Trends" sheet, just without native PivotTable/
    // PivotChart objects (not reliably buildable from a browser, and a
    // flat table is what an AI reading this file back actually wants). ---
    var trendsAoa = [];
    METRICS.forEach(function (metric, metricIdx) {
      if (metricIdx > 0) trendsAoa.push([]); // spacer row between blocks
      trendsAoa.push(["Trends: " + metric.label]);
      var pivot = buildPivot(rows, metric.sourceKey);
      trendsAoa.push(["Semana"].concat(accounts, ["Total"]));
      pivot.weeks.forEach(function (week) {
        var rowTotal = 0;
        var line = [week];
        accounts.forEach(function (acc) {
          var val = pivot.byWeek[week] ? pivot.byWeek[week][acc] : null;
          line.push(val == null ? "" : val);
          if (val != null) rowTotal += val;
        });
        line.push(rowTotal);
        trendsAoa.push(line);
      });
    });
    var trendsSheet = XLSX.utils.aoa_to_sheet(trendsAoa);
    XLSX.utils.book_append_sheet(wb, trendsSheet, "Trends");

    var today = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, "moffin-usage-trends-" + today + ".xlsx");
  });
})();
