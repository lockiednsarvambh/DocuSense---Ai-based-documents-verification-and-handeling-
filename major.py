"""DocuSense AI — FastAPI Backend Server (major.py)."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, Response
from pydantic import BaseModel, Field

from docusense.config import get_settings
from docusense.demo_data import DEMO_DOCUMENTS, DEMO_REQUIREMENTS, TEST_SCENARIOS
from docusense.diff_engine import run_deterministic_analysis
from docusense.exporter import export_csv, export_json, export_pdf, push_to_google_sheets
from docusense.extractor import ExtractionError, extract_document
from docusense.gemini_service import analyze_with_gemini
from docusense.prompts import get_prompt_history
from docusense.storage import Storage

BASE_DIR = Path(__file__).resolve().parent

app = FastAPI(title="DocuSense AI", version="1.0.0")


def _get_storage() -> Storage:
    cfg = get_settings()
    return Storage(Path(cfg.data_dir) / "docusense.db")


class VersionUpdateRequest(BaseModel):
    version_label: str = Field(..., min_length=1, max_length=80)


class AnalyzeRequest(BaseModel):
    document_ids: list[str] = Field(..., min_length=1)
    mode: str = Field(default="baseline", pattern="^(baseline|sequential|contradictions)$")
    baseline_id: Optional[str] = None
    requirements: list[str] = Field(default_factory=list)
    edit_request: Optional[str] = None
    save_report: bool = True
    report_title: Optional[str] = None


class ApplyEditRequest(BaseModel):
    before_text: str = ""
    after_text: str
    reason: str = ""


class ExportPayload(BaseModel):
    report: dict[str, Any]


@app.get("/", response_class=HTMLResponse)
def serve_index() -> FileResponse:
    html_path = BASE_DIR / "major.html"
    if not html_path.exists():
        raise HTTPException(status_code=404, detail="major.html not found.")
    return FileResponse(html_path, media_type="text/html")


@app.get("/major.js")
def serve_js() -> FileResponse:
    js_path = BASE_DIR / "major.js"
    if not js_path.exists():
        raise HTTPException(status_code=404, detail="major.js not found.")
    return FileResponse(js_path, media_type="application/javascript")


@app.get("/api/config")
def get_app_config() -> dict[str, Any]:
    cfg = get_settings()
    return {
        "max_file_size_mb": cfg.max_file_size_mb,
        "max_batch_files": cfg.max_batch_files,
        "batch_group_size": cfg.batch_group_size,
        "gemini_configured": cfg.gemini_configured,
        "gemini_model": cfg.gemini_model if cfg.gemini_configured else None,
        "google_sheets_configured": cfg.google_sheets_configured,
        "supported_extensions": [".pdf", ".docx", ".txt"],
    }


@app.get("/api/prompts")
def get_prompts() -> dict[str, str]:
    return get_prompt_history()


@app.get("/api/documents")
def list_documents() -> dict[str, Any]:
    storage = _get_storage()
    return {"documents": storage.list_documents()}


@app.post("/api/documents/upload")
async def upload_documents(
    files: list[UploadFile] = File(...),
    version_labels: list[str] = Form(default=[]),
) -> dict[str, Any]:
    cfg = get_settings()
    storage = _get_storage()

    if len(files) > cfg.max_batch_files:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Batch contains {len(files)} files, which exceeds the configured limit of "
                f"{cfg.max_batch_files} files per request. Please upload in smaller batches of "
                f"up to {cfg.batch_group_size} files."
            ),
        )

    uploaded: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    for idx, upload in enumerate(files):
        filename = upload.filename or f"document_{idx + 1}.txt"
        label = (
            version_labels[idx].strip()
            if idx < len(version_labels) and version_labels[idx].strip()
            else f"v{idx + 1}"
        )
        raw_bytes = await upload.read()
        try:
            extracted = extract_document(filename, raw_bytes, max_size_bytes=cfg.max_file_size_bytes)
            saved = storage.save_document(
                filename=extracted.filename,
                file_type=extracted.file_type,
                size_bytes=extracted.size_bytes,
                version_label=label,
                page_count=extracted.page_count,
                line_count=extracted.line_count,
                lines=[
                    {"page": ln.page, "line": ln.line, "text": ln.text}
                    for ln in extracted.lines
                ],
                full_text=extracted.full_text,
            )
            uploaded.append(saved)
        except ExtractionError as exc:
            errors.append({"filename": filename, "error": str(exc)})
        except Exception as exc:
            errors.append({"filename": filename, "error": f"Unexpected extraction error: {exc}"})

    return {"uploaded": uploaded, "errors": errors}


@app.post("/api/requirements/extract")
async def extract_requirements_file(file: UploadFile = File(...)) -> dict[str, Any]:
    cfg = get_settings()
    raw_bytes = await file.read()
    try:
        extracted = extract_document(
            file.filename or "requirements.txt",
            raw_bytes,
            max_size_bytes=cfg.max_file_size_bytes,
        )
    except ExtractionError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    items = [ln.text.lstrip("-*•0123456789. ").strip() for ln in extracted.lines if ln.text.strip()]
    return {"filename": extracted.filename, "requirements": [i for i in items if i]}


@app.patch("/api/documents/{doc_id}/version")
def update_document_version(doc_id: str, req: VersionUpdateRequest) -> dict[str, Any]:
    storage = _get_storage()
    updated = storage.update_version_label(doc_id, req.version_label)
    if not updated:
        raise HTTPException(status_code=404, detail="Document not found.")
    return {"document": updated}


@app.delete("/api/documents/{doc_id}")
def remove_document(doc_id: str) -> dict[str, bool]:
    storage = _get_storage()
    if not storage.delete_document(doc_id):
        raise HTTPException(status_code=404, detail="Document not found.")
    return {"deleted": True}


@app.post("/api/documents/{doc_id}/edit")
def apply_document_edit(doc_id: str, req: ApplyEditRequest) -> dict[str, Any]:
    storage = _get_storage()
    try:
        updated = storage.apply_edit(doc_id, req.before_text, req.after_text, req.reason)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"document": updated}


@app.post("/api/documents/{doc_id}/undo")
def undo_document_edit(doc_id: str) -> dict[str, Any]:
    storage = _get_storage()
    try:
        updated = storage.undo_edit(doc_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"document": updated}


@app.post("/api/demo/load")
def load_demo_dataset() -> dict[str, Any]:
    cfg = get_settings()
    storage = _get_storage()
    loaded_docs = []
    for item in DEMO_DOCUMENTS:
        raw = item["content"].encode("utf-8")
        extracted = extract_document(item["filename"], raw, max_size_bytes=cfg.max_file_size_bytes)
        saved = storage.save_document(
            filename=extracted.filename,
            file_type=extracted.file_type,
            size_bytes=extracted.size_bytes,
            version_label=item["version_label"],
            page_count=extracted.page_count,
            line_count=extracted.line_count,
            lines=[
                {"page": ln.page, "line": ln.line, "text": ln.text}
                for ln in extracted.lines
            ],
            full_text=extracted.full_text,
        )
        loaded_docs.append(saved)

    return {
        "documents": loaded_docs,
        "requirements": DEMO_REQUIREMENTS,
        "scenarios": TEST_SCENARIOS,
    }


@app.post("/api/analyze")
def analyze_documents(req: AnalyzeRequest) -> dict[str, Any]:
    cfg = get_settings()
    storage = _get_storage()
    docs = storage.get_documents(req.document_ids)
    if not docs:
        raise HTTPException(status_code=404, detail="No matching documents found for analysis.")
    if len(docs) < 2 and req.mode in ("baseline", "sequential"):
        raise HTTPException(
            status_code=400,
            detail="Select at least 2 documents to run baseline or sequential comparison.",
        )

    det_result = run_deterministic_analysis(
        docs=docs,
        mode=req.mode,
        baseline_id=req.baseline_id,
        requirements=req.requirements,
    )
    ai_result = analyze_with_gemini(
        docs=docs,
        deterministic_result=det_result,
        requirements=req.requirements,
        edit_request=req.edit_request,
        settings=cfg,
    )

    doc_meta = [
        {
            "id": d["id"],
            "filename": d["filename"],
            "version_label": d["version_label"],
            "file_type": d["file_type"],
            "line_count": d["line_count"],
            "page_count": d["page_count"],
        }
        for d in docs
    ]

    report: dict[str, Any] = {
        "mode": det_result["mode"],
        "baseline_id": det_result["baseline_id"],
        "documents": doc_meta,
        "requirements": req.requirements,
        "summary_counts": det_result["summary_counts"],
        "changes": ai_result["changes"],
        "contradictions": det_result["contradictions"],
        "verification": ai_result["verification"],
        "proposed_edits": ai_result["proposed_edits"],
        "grouped_by_document": det_result["grouped_by_document"],
        "ai_status": ai_result["ai_status"],
        "ai_message": ai_result["ai_message"],
        "ai_summary": ai_result["ai_summary"],
    }

    # Keep grouped_by_document synced with AI-enriched changes & verification
    changes_by_target: dict[str, list[dict[str, Any]]] = {}
    for chg in report["changes"]:
        tid = chg.get("target_document_id") or (chg.get("document_ids") or [""])[-1]
        changes_by_target.setdefault(tid, []).append(chg)
    ver_by_doc: dict[str, list[dict[str, Any]]] = {}
    for v in report["verification"]:
        ver_by_doc.setdefault(v.get("document_id", ""), []).append(v)
    for grp in report["grouped_by_document"]:
        did = grp["document_id"]
        if did in changes_by_target:
            grp["changes"] = changes_by_target[did]
        if did in ver_by_doc:
            grp["verification"] = ver_by_doc[did]

    if req.save_report:
        title = (req.report_title or "").strip() or (
            f"{len(docs)} Docs ({req.mode.title()} Comparison)"
        )
        report = storage.save_report(title, report)

    return report


@app.get("/api/history")
def get_history(q: str = Query(default="")) -> dict[str, Any]:
    storage = _get_storage()
    return {"reports": storage.list_reports(query=q)}


@app.get("/api/history/{report_id}")
def get_history_report(report_id: str) -> dict[str, Any]:
    storage = _get_storage()
    report = storage.get_report(report_id)
    if not report:
        raise HTTPException(status_code=404, detail="Report not found.")
    return report


@app.delete("/api/history/{report_id}")
def delete_history_report(report_id: str) -> dict[str, bool]:
    storage = _get_storage()
    if not storage.delete_report(report_id):
        raise HTTPException(status_code=404, detail="Report not found.")
    return {"deleted": True}


@app.post("/api/export/{fmt}")
def export_report(fmt: str, payload: ExportPayload) -> Response:
    fmt_lower = fmt.lower()
    if fmt_lower == "json":
        content = export_json(payload.report)
        return Response(
            content=content,
            media_type="application/json",
            headers={"Content-Disposition": 'attachment; filename="docusense_report.json"'},
        )
    if fmt_lower == "csv":
        content = export_csv(payload.report)
        return Response(
            content=content,
            media_type="text/csv",
            headers={"Content-Disposition": 'attachment; filename="docusense_report.csv"'},
        )
    if fmt_lower == "pdf":
        content = export_pdf(payload.report)
        return Response(
            content=content,
            media_type="application/pdf",
            headers={"Content-Disposition": 'attachment; filename="docusense_report.pdf"'},
        )
    raise HTTPException(status_code=400, detail=f"Unsupported export format: {fmt}")


@app.post("/api/export/google-sheets")
def export_to_google_sheets(payload: ExportPayload) -> dict[str, Any]:
    cfg = get_settings()
    try:
        return push_to_google_sheets(payload.report, settings=cfg)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Google Sheets export failed: {exc}") from exc


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("major:app", host="127.0.0.1", port=8000, reload=True)
