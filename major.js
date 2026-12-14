"use strict";

const state = {
  config: {
    max_file_size_mb: 10,
    max_batch_files: 12,
    batch_group_size: 4,
    gemini_configured: false,
    google_sheets_configured: false,
  },
  documents: [], // { id, filename, version_label, file_type, size_bytes, page_count, line_count, editable_text, original_text, edit_history, error?, selected }
  baselineId: null,
  currentReport: null,
  activeResultTab: "changes",
  editingDocId: null,
};

// ---------- Helpers ----------
function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(msg, kind = "info") {
  const el = $("globalToast");
  el.textContent = msg;
  el.className = `pill ${kind}`;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 4500);
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const contentType = res.headers.get("content-type") || "";
  const data = contentType.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    const detail = typeof data === "object" && data.detail ? data.detail : String(data);
    throw new Error(detail || `HTTP ${res.status}`);
  }
  return data;
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// ---------- Initialization ----------
async function init() {
  bindNavigation();
  bindUploadControls();
  bindAnalysisControls();
  bindExportControls();
  bindModalControls();
  bindHistoryControls();

  await Promise.all([loadConfig(), loadPrompts(), refreshDocuments(), loadHistory()]);
}

async function loadConfig() {
  try {
    state.config = await apiJson("/api/config");
    const gemPill = $("geminiStatusPill");
    if (state.config.gemini_configured) {
      gemPill.textContent = `Gemini Connected (${state.config.gemini_model})`;
      gemPill.className = "pill ok";
    } else {
      gemPill.textContent = "Gemini Not Configured (Deterministic Mode)";
      gemPill.className = "pill warn";
    }

    const sheetsPill = $("sheetsStatusPill");
    if (state.config.google_sheets_configured) {
      sheetsPill.textContent = "Google Sheets: Configured";
      sheetsPill.className = "pill ok";
      $("exportSheetsBtn").classList.remove("hidden");
    } else {
      sheetsPill.textContent = "Google Sheets: Optional (Not Configured)";
      sheetsPill.className = "pill";
      $("exportSheetsBtn").classList.add("hidden");
    }

    $("limitsPill").textContent =
      `Max ${state.config.max_file_size_mb} MB/file · Batch group: ${state.config.batch_group_size} · Max ${state.config.max_batch_files}/req`;
  } catch (err) {
    showToast(`Config load failed: ${err.message}`, "danger");
  }
}

async function loadPrompts() {
  try {
    const prompts = await apiJson("/api/prompts");
    $("promptInitial").textContent = prompts.initial || "";
    $("promptImproved").textContent = prompts.improved || "";
    $("promptFinal").textContent = prompts.final || "";
  } catch (err) {
    $("promptInitial").textContent = "Failed to load prompts.";
  }
}

async function refreshDocuments() {
  try {
    const data = await apiJson("/api/documents");
    state.documents = (data.documents || []).map((d) => ({ ...d, selected: true }));
    if (!state.baselineId && state.documents.length > 0) {
      state.baselineId = state.documents[0].id;
    }
    renderDocumentList();
  } catch (err) {
    showToast(`Failed to load documents: ${err.message}`, "danger");
  }
}

// ---------- Navigation ----------
function bindNavigation() {
  document.querySelectorAll(".nav-tabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".nav-tabs .tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const view = btn.dataset.view;
      ["workspace", "history", "prompts"].forEach((v) => {
        $(`view-${v}`).classList.toggle("hidden", v !== view);
      });
      if (view === "history") loadHistory();
    });
  });

  $("loadDemoBtn").addEventListener("click", handleLoadDemo);
}

async function handleLoadDemo() {
  const btn = $("loadDemoBtn");
  btn.disabled = true;
  btn.textContent = "Loading Demo...";
  try {
    const data = await apiJson("/api/demo/load", { method: "POST" });
    const newDocs = (data.documents || []).map((d) => ({ ...d, selected: true }));
    state.documents = [...newDocs, ...state.documents];
    if (newDocs.length > 0) state.baselineId = newDocs[0].id;
    $("requirementsInput").value = (data.requirements || []).join("\n");
    $("reportTitleInput").value = "CloudVault SLA Demo (4 Versions, 5 Scenarios)";

    const scenBox = $("demoScenariosBox");
    scenBox.innerHTML =
      `<strong>Demo Scenarios Loaded:</strong><ul style="margin:6px 0 0 18px;">` +
      (data.scenarios || [])
        .map((s) => `<li><strong>${escapeHtml(s.name)}:</strong> ${escapeHtml(s.description)}</li>`)
        .join("") +
      `</ul>`;
    scenBox.classList.remove("hidden");

    renderDocumentList();
    showToast("Demo dataset loaded! Click 'Run Deterministic Diff + Gemini Analysis'.", "ok");
  } catch (err) {
    showToast(`Failed to load demo: ${err.message}`, "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = "Load Demo Dataset";
  }
}

// ---------- Upload & Document Slots ----------
function bindUploadControls() {
  const dropzone = $("dropzone");
  const fileInput = $("fileInput");

  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });

  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    if (e.dataTransfer?.files?.length) {
      handleFileBatch(Array.from(e.dataTransfer.files));
    }
  });

  fileInput.addEventListener("change", (e) => {
    if (e.target.files?.length) {
      handleFileBatch(Array.from(e.target.files));
      fileInput.value = "";
    }
  });

  $("clearDocsBtn").addEventListener("click", async () => {
    for (const doc of state.documents) {
      if (doc.id && !doc.isErrorSlot) {
        await apiJson(`/api/documents/${doc.id}`, { method: "DELETE" }).catch(() => {});
      }
    }
    state.documents = [];
    state.baselineId = null;
    $("uploadAlert").classList.add("hidden");
    renderDocumentList();
    showToast("Document list cleared.", "info");
  });

  $("reqFileInput").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append("file", file);
    try {
      const data = await apiJson("/api/requirements/extract", { method: "POST", body: form });
      const existing = $("requirementsInput").value.trim();
      const added = (data.requirements || []).join("\n");
      $("requirementsInput").value = existing ? `${existing}\n${added}` : added;
      showToast(`Imported ${data.requirements.length} checklist items from ${data.filename}.`, "ok");
    } catch (err) {
      showToast(`Checklist import failed: ${err.message}`, "danger");
    } finally {
      e.target.value = "";
    }
  });
}

async function handleFileBatch(files) {
  const alertEl = $("uploadAlert");
  alertEl.classList.add("hidden");

  const groupSize = Math.max(1, state.config.batch_group_size || 4);
  const maxBatch = state.config.max_batch_files || 12;

  if (files.length > maxBatch) {
    alertEl.innerHTML =
      `<strong>Batch Limit Notice:</strong> You selected ${files.length} files, which exceeds the ` +
      `${maxBatch}-file single-batch limit. Processing the first ${maxBatch} files in groups of ${groupSize}; ` +
      `you can upload the remaining ${files.length - maxBatch} files in the next batch.`;
    alertEl.classList.remove("hidden");
    files = files.slice(0, maxBatch);
  }

  const progressWrap = $("uploadProgressWrap");
  const progressText = $("uploadProgressText");
  const progressFill = $("uploadProgressFill");
  progressWrap.classList.add("visible");

  let processed = 0;
  const total = files.length;

  for (let i = 0; i < total; i += groupSize) {
    const chunk = files.slice(i, i + groupSize);
    const formData = new FormData();
    chunk.forEach((f, idx) => {
      formData.append("files", f);
      formData.append("version_labels", `v${state.documents.length + idx + 1}`);
    });

    progressText.textContent = `Extracting group ${Math.floor(i / groupSize) + 1} (${processed}/${total} files)...`;
    progressFill.style.width = `${Math.round((processed / total) * 100)}%`;

    try {
      const res = await apiJson("/api/documents/upload", { method: "POST", body: formData });
      const newDocs = (res.uploaded || []).map((d) => ({ ...d, selected: true }));
      const errSlots = (res.errors || []).map((e, idx) => ({
        id: `err_${Date.now()}_${idx}`,
        filename: e.filename,
        version_label: "Error",
        error: e.error,
        isErrorSlot: true,
        selected: false,
      }));
      state.documents.push(...newDocs, ...errSlots);
      if (!state.baselineId && newDocs.length > 0) {
        state.baselineId = newDocs[0].id;
      }
    } catch (err) {
      alertEl.textContent = `Batch upload error: ${err.message}`;
      alertEl.classList.remove("hidden");
    }

    processed += chunk.length;
    progressFill.style.width = `${Math.round((processed / total) * 100)}%`;
  }

  progressText.textContent = `Completed ${processed}/${total} files.`;
  setTimeout(() => progressWrap.classList.remove("visible"), 1200);
  renderDocumentList();
}

function renderDocumentList() {
  const container = $("docList");
  if (state.documents.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        No documents uploaded yet. Drag files above or click <strong>Load Demo Dataset</strong> to test 4 SLA versions + 5 scenarios.
      </div>`;
    return;
  }

  container.innerHTML = state.documents
    .map((doc) => {
      if (doc.isErrorSlot) {
        return `
          <div class="doc-row error-row">
            <div class="doc-top">
              <div class="doc-name-wrap">
                <span class="pill danger">Extraction Failed</span>
                <span class="doc-name">${escapeHtml(doc.filename)}</span>
              </div>
              <button class="btn btn-sm btn-danger" onclick="removeErrorSlot('${escapeHtml(doc.id)}')" type="button">Dismiss</button>
            </div>
            <div style="color:var(--danger); font-size:0.84rem;">${escapeHtml(doc.error)}</div>
          </div>`;
      }

      const isBase = state.baselineId === doc.id;
      const pageInfo = doc.page_count ? `${doc.page_count} pages · ` : "";
      const editsCount = (doc.edit_history || []).length;
      const editBadge = editsCount > 0 ? `<span class="pill teal">${editsCount} edit(s) in copy</span>` : "";

      return `
        <div class="doc-row ${isBase ? "baseline" : ""}">
          <div class="doc-top">
            <div class="doc-name-wrap">
              <input type="checkbox" aria-label="Include ${escapeHtml(doc.filename)}"
                ${doc.selected ? "checked" : ""}
                onchange="toggleDocSelected('${escapeHtml(doc.id)}', this.checked)"
                style="width:18px; height:18px; accent-color:var(--teal);" />
              <div>
                <div class="doc-name">${escapeHtml(doc.filename)}</div>
                <div class="doc-meta">${escapeHtml((doc.file_type || "").toUpperCase())} · ${formatBytes(doc.size_bytes)} · ${pageInfo}${doc.line_count} lines</div>
              </div>
            </div>
            <div class="pill-group">
              <span class="pill ok">Extracted</span>
              ${editBadge}
            </div>
          </div>

          <div class="doc-controls">
            <input type="text" aria-label="Version label for ${escapeHtml(doc.filename)}"
              value="${escapeHtml(doc.version_label)}"
              onchange="updateVersionLabel('${escapeHtml(doc.id)}', this.value)"
              placeholder="Version label (e.g., v1.0)" />
            <label class="radio-pill">
              <input type="radio" name="baselineDoc" ${isBase ? "checked" : ""}
                onchange="setBaseline('${escapeHtml(doc.id)}')" style="accent-color:var(--teal);" />
              Baseline
            </label>
            <button class="btn btn-sm" type="button" onclick="openEditModal('${escapeHtml(doc.id)}')">Edit Copy</button>
            <button class="btn btn-sm btn-danger" type="button" onclick="deleteDoc('${escapeHtml(doc.id)}')">Remove</button>
          </div>
        </div>`;
    })
    .join("");
}

window.toggleDocSelected = function (docId, checked) {
  const doc = state.documents.find((d) => d.id === docId);
  if (doc) doc.selected = checked;
};

window.setBaseline = function (docId) {
  state.baselineId = docId;
  renderDocumentList();
};

window.updateVersionLabel = async function (docId, newLabel) {
  try {
    const res = await apiJson(`/api/documents/${docId}/version`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version_label: newLabel }),
    });
    const idx = state.documents.findIndex((d) => d.id === docId);
    if (idx !== -1) state.documents[idx] = { ...res.document, selected: state.documents[idx].selected };
    showToast("Version label updated.", "ok");
  } catch (err) {
    showToast(`Failed to update version: ${err.message}`, "danger");
  }
};

window.removeErrorSlot = function (id) {
  state.documents = state.documents.filter((d) => d.id !== id);
  renderDocumentList();
};

window.deleteDoc = async function (docId) {
  try {
    await apiJson(`/api/documents/${docId}`, { method: "DELETE" });
    state.documents = state.documents.filter((d) => d.id !== docId);
    if (state.baselineId === docId) {
      const firstValid = state.documents.find((d) => !d.isErrorSlot);
      state.baselineId = firstValid ? firstValid.id : null;
    }
    renderDocumentList();
    showToast("Document removed.", "info");
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, "danger");
  }
};

// ---------- Analysis ----------
function bindAnalysisControls() {
  $("runAnalysisBtn").addEventListener("click", runAnalysis);

  document.querySelectorAll("[data-rtab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-rtab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeResultTab = btn.dataset.rtab;
      renderResultsBody();
    });
  });

  $("filterCategory").addEventListener("change", renderResultsBody);
  $("filterSeverity").addEventListener("change", renderResultsBody);
}

async function runAnalysis() {
  const selectedDocs = state.documents.filter((d) => d.selected && !d.isErrorSlot);
  const mode = $("comparisonMode").value;

  if (selectedDocs.length === 0) {
    showToast("Please upload or select at least 1 document.", "warn");
    return;
  }
  if ((mode === "baseline" || mode === "sequential") && selectedDocs.length < 2) {
    showToast("Select at least 2 documents for baseline or sequential comparison.", "warn");
    return;
  }

  const reqs = $("requirementsInput")
    .value.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  const btn = $("runAnalysisBtn");
  btn.disabled = true;
  btn.textContent = "Analyzing documents...";

  try {
    const report = await apiJson("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        document_ids: selectedDocs.map((d) => d.id),
        mode,
        baseline_id: state.baselineId,
        requirements: reqs,
        edit_request: $("editRequestInput").value.trim() || null,
        save_report: true,
        report_title: $("reportTitleInput").value.trim() || null,
      }),
    });
    renderReport(report);
    showToast("Analysis complete and saved to history.", "ok");
  } catch (err) {
    showToast(`Analysis failed: ${err.message}`, "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = "Run Deterministic Diff + Gemini Analysis";
  }
}

function renderReport(report) {
  state.currentReport = report;
  $("resultsSection").classList.remove("hidden");
  $("resultMetaText").textContent =
    `${report.title || "Report"} · Mode: ${report.mode} · ${(report.documents || []).length} documents`;

  const notice = $("aiNoticeBanner");
  if (report.ai_status === "ok") {
    notice.className = "alert alert-info";
    notice.innerHTML = `<strong>Verification Notice:</strong> ${escapeHtml(report.ai_message)} Deterministic diff lines are exact; AI categories, severity, and impact explanations must be manually verified.`;
  } else {
    notice.className = "alert alert-warn";
    notice.innerHTML = `<strong>Deterministic Mode:</strong> ${escapeHtml(report.ai_message || "Showing deterministic findings only.")}`;
  }

  const summaryBox = $("aiSummaryBox");
  if (report.ai_summary) {
    summaryBox.innerHTML = `<strong>AI Executive Summary (Needs Human Review):</strong> ${escapeHtml(report.ai_summary)}`;
    summaryBox.classList.remove("hidden");
  } else {
    summaryBox.classList.add("hidden");
  }

  const c = report.summary_counts || {};
  $("kpiGrid").innerHTML = `
    <div class="kpi-card teal"><div class="kpi-label">Documents</div><div class="kpi-value">${c.total_documents ?? 0}</div></div>
    <div class="kpi-card"><div class="kpi-label">Total Changes</div><div class="kpi-value">${c.total_changes ?? 0}</div></div>
    <div class="kpi-card teal"><div class="kpi-label">Additions</div><div class="kpi-value">${c.additions ?? 0}</div></div>
    <div class="kpi-card danger"><div class="kpi-label">Removals</div><div class="kpi-value">${c.removals ?? 0}</div></div>
    <div class="kpi-card warn"><div class="kpi-label">Modifications</div><div class="kpi-value">${c.modifications ?? 0}</div></div>
    <div class="kpi-card danger"><div class="kpi-label">Conflicts</div><div class="kpi-value">${c.conflicting_values ?? 0}</div></div>
    <div class="kpi-card warn"><div class="kpi-label">Missing Reqs</div><div class="kpi-value">${c.missing_requirements ?? 0}</div></div>
  `;

  renderResultsBody();
  $("resultsSection").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderEvidenceHtml(evidenceList) {
  if (!evidenceList || !evidenceList.length) return "";
  return evidenceList
    .map((ev) => {
      const loc = ev.page ? `Page ${ev.page}, Line ${ev.line}` : `Line ${ev.line ?? "?"}`;
      return `
        <div class="quote-box">
          <span class="quote-ref">${escapeHtml(ev.version_label || ev.document_id)} · ${escapeHtml(loc)}</span>
          ${escapeHtml(ev.quote)}
        </div>`;
    })
    .join("");
}

function renderChangeCard(chg) {
  const sevClass = chg.severity === "critical" ? "danger" : chg.severity === "major" ? "warn" : "info";
  const sourceBadge = chg.ai_enriched
    ? `<span class="pill warn">AI Enriched · Manual Review Required</span>`
    : `<span class="pill ok">Deterministic Diff</span>`;

  const targetId = chg.target_document_id || (chg.document_ids || [])[chg.document_ids.length - 1] || "";
  const canEdit = Boolean(targetId && state.documents.some((d) => d.id === targetId));

  return `
    <div class="finding-card">
      <div class="finding-header">
        <div class="finding-badges">
          <span class="pill teal">${escapeHtml(chg.change_id)}</span>
          <span class="pill">${escapeHtml(chg.pair_label || "")}</span>
          <span class="pill info">${escapeHtml(chg.change_type)}</span>
          <span class="pill">${escapeHtml(chg.category)}</span>
          <span class="pill ${sevClass}">${escapeHtml(chg.severity)}</span>
          ${sourceBadge}
        </div>
        ${
          canEdit
            ? `<button class="btn btn-sm" type="button" onclick='openEditFromChange(${JSON.stringify(targetId)}, ${JSON.stringify(chg.after_text || chg.before_text || "")}, ${JSON.stringify(chg.before_text || "")}, ${JSON.stringify(chg.impact || "")})'>Review &amp; Edit Copy</button>`
            : ""
        }
      </div>
      <div style="font-size:0.9rem; color:var(--text-primary); margin-bottom:6px;">
        ${escapeHtml(chg.impact)}
      </div>
      ${chg.verification_note ? `<div class="doc-meta" style="margin-bottom:6px;">Reviewer note: ${escapeHtml(chg.verification_note)}</div>` : ""}
      ${renderEvidenceHtml(chg.evidence)}
    </div>`;
}

function renderResultsBody() {
  const report = state.currentReport;
  const body = $("resultsBody");
  if (!report) {
    body.innerHTML = `<div class="empty-state">Run an analysis to view findings.</div>`;
    return;
  }

  const catFilter = $("filterCategory").value;
  const sevFilter = $("filterSeverity").value;

  if (state.activeResultTab === "changes") {
    const filtered = (report.changes || []).filter((c) => {
      const okCat = catFilter === "all" || c.category === catFilter;
      const okSev = sevFilter === "all" || c.severity === sevFilter;
      return okCat && okSev;
    });
    if (!filtered.length) {
      body.innerHTML = `<div class="empty-state">No changes match the current filters.</div>`;
      return;
    }
    body.innerHTML = `<div class="finding-list">${filtered.map(renderChangeCard).join("")}</div>`;
    return;
  }

  if (state.activeResultTab === "grouped") {
    const groups = report.grouped_by_document || [];
    if (!groups.length) {
      body.innerHTML = `<div class="empty-state">No document groups available.</div>`;
      return;
    }
    body.innerHTML = `<div class="finding-list">${groups
      .map(
        (g) => `
      <div class="finding-card">
        <div class="finding-header">
          <div>
            <strong>${escapeHtml(g.filename)}</strong>
            <span class="pill teal" style="margin-left:8px;">${escapeHtml(g.version_label)}</span>
          </div>
          <span class="doc-meta">${(g.changes || []).length} change(s) · ${(g.verification || []).length} req check(s)</span>
        </div>
        ${
          (g.changes || []).length
            ? `<div class="finding-list">${g.changes.map(renderChangeCard).join("")}</div>`
            : `<div class="doc-meta">Baseline or no changes detected for this version.</div>`
        }
      </div>`
      )
      .join("")}</div>`;
    return;
  }

  if (state.activeResultTab === "contradictions") {
    const list = report.contradictions || [];
    if (!list.length) {
      body.innerHTML = `<div class="empty-state">No cross-document date or numerical contradictions detected.</div>`;
      return;
    }
    body.innerHTML = `<div class="finding-list">${list
      .map(
        (c) => `
      <div class="finding-card">
        <div class="finding-header">
          <div class="finding-badges">
            <span class="pill danger">${escapeHtml(c.conflict_id)}</span>
            <span class="pill warn">${escapeHtml(c.kind)}</span>
            <span class="pill ok">Deterministic Contradiction</span>
          </div>
        </div>
        <div style="margin-bottom:6px;">${escapeHtml(c.summary)}</div>
        ${renderEvidenceHtml(c.evidence)}
      </div>`
      )
      .join("")}</div>`;
    return;
  }

  if (state.activeResultTab === "verification") {
    const list = report.verification || [];
    if (!list.length) {
      body.innerHTML = `<div class="empty-state">No requirements or checklist items were supplied for this run.</div>`;
      return;
    }
    body.innerHTML = `<div class="finding-list">${list
      .map((v) => {
        const stClass =
          v.status === "met" ? "ok" : v.status === "conflict" ? "danger" : v.status === "missing" ? "warn" : "info";
        const srcPill =
          v.source_type === "ai_suggestion"
            ? `<span class="pill warn">AI Suggestion · Review</span>`
            : `<span class="pill ok">Deterministic Check</span>`;
        return `
        <div class="finding-card">
          <div class="finding-header">
            <div class="finding-badges">
              <span class="pill ${stClass}">${escapeHtml(v.status.toUpperCase())}</span>
              <span class="pill">${escapeHtml(v.version_label || v.document_id)}</span>
              ${srcPill}
            </div>
          </div>
          <div style="font-weight:600; margin-bottom:6px;">${escapeHtml(v.requirement)}</div>
          ${(v.evidence || []).map((ev) => `<div class="quote-box">${escapeHtml(ev)}</div>`).join("")}
        </div>`;
      })
      .join("")}</div>`;
    return;
  }

  if (state.activeResultTab === "proposed") {
    const edits = report.proposed_edits || [];
    if (!edits.length) {
      body.innerHTML = `<div class="empty-state">No AI proposed edits were generated. Enter an Optional AI Edit Request before running analysis, or click "Review &amp; Edit Copy" on any change.</div>`;
      return;
    }
    body.innerHTML = `<div class="finding-list">${edits
      .map(
        (ed) => `
      <div class="finding-card">
        <div class="finding-header">
          <div class="finding-badges">
            <span class="pill warn">AI Proposed Edit · Review Required</span>
            <span class="pill">${escapeHtml(ed.document_id)}</span>
            ${ed.location ? `<span class="pill info">${escapeHtml(ed.location)}</span>` : ""}
          </div>
          <button class="btn btn-sm btn-primary" type="button" onclick='openEditFromChange(${JSON.stringify(ed.document_id)}, ${JSON.stringify(ed.before)}, ${JSON.stringify(ed.proposed_text)}, ${JSON.stringify(ed.reason)})'>Preview &amp; Apply</button>
        </div>
        <div style="margin-bottom:8px;">${escapeHtml(ed.reason)}</div>
        <div class="quote-box removed"><span class="quote-ref">Before</span>${escapeHtml(ed.before)}</div>
        <div class="quote-box"><span class="quote-ref">Proposed Replacement</span>${escapeHtml(ed.proposed_text)}</div>
      </div>`
      )
      .join("")}</div>`;
  }
}

// ---------- Editing Safeguards Modal ----------
function bindModalControls() {
  $("closeEditModalBtn").addEventListener("click", () => $("editModalBackdrop").classList.remove("open"));
  $("applyEditBtn").addEventListener("click", applyModalEdit);
  $("undoEditBtn").addEventListener("click", undoModalEdit);
  $("downloadEditableBtn").addEventListener("click", downloadEditableCopy);
}

window.openEditModal = function (docId) {
  const doc = state.documents.find((d) => d.id === docId);
  if (!doc) return;
  state.editingDocId = docId;
  $("editTargetInfo").textContent = `Editing copy of: ${doc.filename} (${doc.version_label}) · ${(doc.edit_history || []).length} applied edit(s)`;
  $("editBeforeText").value = "";
  $("editAfterText").value = "";
  $("editReasonInput").value = "";
  $("editableFullPreview").textContent = doc.editable_text || "";
  $("editModalStatus").classList.add("hidden");
  $("editModalBackdrop").classList.add("open");
};

window.openEditFromChange = function (docId, beforeText, afterText, reason) {
  window.openEditModal(docId);
  $("editBeforeText").value = beforeText || "";
  $("editAfterText").value = afterText || "";
  $("editReasonInput").value = reason || "";
};

async function applyModalEdit() {
  if (!state.editingDocId) return;
  const statusEl = $("editModalStatus");
  try {
    const res = await apiJson(`/api/documents/${state.editingDocId}/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        before_text: $("editBeforeText").value,
        after_text: $("editAfterText").value,
        reason: $("editReasonInput").value,
      }),
    });
    const updated = res.document;
    const idx = state.documents.findIndex((d) => d.id === state.editingDocId);
    if (idx !== -1) state.documents[idx] = { ...updated, selected: state.documents[idx].selected };

    $("editableFullPreview").textContent = updated.editable_text;
    $("editTargetInfo").textContent = `Editing copy of: ${updated.filename} (${updated.version_label}) · ${(updated.edit_history || []).length} applied edit(s)`;
    statusEl.className = "alert alert-success";
    statusEl.textContent = "Edit applied to editable copy. Original uploaded file remains unchanged.";
    statusEl.classList.remove("hidden");
    renderDocumentList();
  } catch (err) {
    statusEl.className = "alert alert-danger";
    statusEl.textContent = err.message;
    statusEl.classList.remove("hidden");
  }
}

async function undoModalEdit() {
  if (!state.editingDocId) return;
  const statusEl = $("editModalStatus");
  try {
    const res = await apiJson(`/api/documents/${state.editingDocId}/undo`, { method: "POST" });
    const updated = res.document;
    const idx = state.documents.findIndex((d) => d.id === state.editingDocId);
    if (idx !== -1) state.documents[idx] = { ...updated, selected: state.documents[idx].selected };

    $("editableFullPreview").textContent = updated.editable_text;
    $("editTargetInfo").textContent = `Editing copy of: ${updated.filename} (${updated.version_label}) · ${(updated.edit_history || []).length} applied edit(s)`;
    statusEl.className = "alert alert-info";
    statusEl.textContent = "Last edit undone.";
    statusEl.classList.remove("hidden");
    renderDocumentList();
  } catch (err) {
    statusEl.className = "alert alert-danger";
    statusEl.textContent = err.message;
    statusEl.classList.remove("hidden");
  }
}

function downloadEditableCopy() {
  const doc = state.documents.find((d) => d.id === state.editingDocId);
  if (!doc) return;
  const blob = new Blob([doc.editable_text || ""], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `editable_${doc.filename.replace(/\.[^.]+$/, "")}.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------- History ----------
function bindHistoryControls() {
  let timer;
  $("historySearchInput").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(loadHistory, 200);
  });
}

async function loadHistory() {
  const q = $("historySearchInput").value.trim();
  try {
    const data = await apiJson(`/api/history?q=${encodeURIComponent(q)}`);
    const reports = data.reports || [];
    const listEl = $("historyList");
    if (!reports.length) {
      listEl.innerHTML = `<div class="empty-state">No saved comparison reports match your search.</div>`;
      return;
    }
    listEl.innerHTML = reports
      .map((r) => {
        const c = r.summary_counts || {};
        return `
        <div class="finding-card">
          <div class="finding-header">
            <div>
              <strong>${escapeHtml(r.title)}</strong>
              <div class="doc-meta">${new Date(r.created_at).toLocaleString()} · Mode: ${escapeHtml(r.mode)}</div>
            </div>
            <div style="display:flex; gap:8px;">
              <button class="btn btn-sm btn-primary" type="button" onclick="reopenReport('${escapeHtml(r.report_id)}')">Reopen</button>
              <button class="btn btn-sm btn-danger" type="button" onclick="deleteHistoryReport('${escapeHtml(r.report_id)}')">Delete</button>
            </div>
          </div>
          <div class="pill-group">
            <span class="pill">${(r.document_names || []).length} docs</span>
            <span class="pill teal">${c.total_changes ?? 0} changes</span>
            <span class="pill danger">${c.conflicting_values ?? 0} conflicts</span>
            <span class="pill warn">${c.missing_requirements ?? 0} missing reqs</span>
          </div>
          <div class="doc-meta" style="margin-top:8px;">
            Files: ${escapeHtml((r.document_names || []).join(", "))}
          </div>
        </div>`;
      })
      .join("");
  } catch (err) {
    showToast(`Failed to load history: ${err.message}`, "danger");
  }
}

window.reopenReport = async function (reportId) {
  try {
    const report = await apiJson(`/api/history/${reportId}`);
    document.querySelector('.nav-tabs .tab-btn[data-view="workspace"]').click();
    renderReport(report);
    showToast("Saved report reopened.", "ok");
  } catch (err) {
    showToast(`Failed to reopen report: ${err.message}`, "danger");
  }
};

window.deleteHistoryReport = async function (reportId) {
  try {
    await apiJson(`/api/history/${reportId}`, { method: "DELETE" });
    loadHistory();
    showToast("Report deleted from history.", "info");
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, "danger");
  }
};

// ---------- Exports ----------
function bindExportControls() {
  $("exportPdfBtn").addEventListener("click", () => downloadExport("pdf", "docusense_report.pdf"));
  $("exportCsvBtn").addEventListener("click", () => downloadExport("csv", "docusense_report.csv"));
  $("exportJsonBtn").addEventListener("click", () => downloadExport("json", "docusense_report.json"));
  $("exportSheetsBtn").addEventListener("click", pushGoogleSheets);
}

async function downloadExport(fmt, filename) {
  if (!state.currentReport) return;
  try {
    const res = await fetch(`/api/export/${fmt}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ report: state.currentReport }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Exported ${filename}.`, "ok");
  } catch (err) {
    showToast(`Export failed: ${err.message}`, "danger");
  }
}

async function pushGoogleSheets() {
  if (!state.currentReport) return;
  try {
    const res = await apiJson("/api/export/google-sheets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ report: state.currentReport }),
    });
    showToast(`Pushed ${res.rows_sent} rows to Google Sheets.`, "ok");
  } catch (err) {
    showToast(`Google Sheets error: ${err.message}`, "danger");
  }
}

document.addEventListener("DOMContentLoaded", init);
