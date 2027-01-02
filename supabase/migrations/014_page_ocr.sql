-- Shaberu migration 014 — Batch 18: on-device OCR for scanned PDFs + image documents.
--
-- Why columns on document_pages (not a sibling table):
--   * OCR text REPLACES the page's empty text layer, so it belongs on the
--     page row itself (content = OCR text). A sibling table would force every
--     reader/query path to join twice.
--   * The columns are all nullable and additive — existing rows are untouched
--     (`ocr_source` defaults to 'none'), and the backend degrades gracefully
--     (text-only saves + IndexedDB box fallback) until this migration runs.
--
-- Idempotent: safe to re-run on existing and fresh projects.

-- -- page-level OCR metadata --------------------------------------------------
alter table public.document_pages
    add column if not exists ocr_source text
        constraint document_pages_ocr_source_check
        check (ocr_source in ('none', 'tesseract')),
    add column if not exists ocr_language text,
    add column if not exists ocr_confidence real,
    add column if not exists ocr_boxes jsonb;

update public.document_pages
set ocr_source = 'none'
where ocr_source is null;

alter table public.document_pages
    alter column ocr_source set default 'none';

-- -- image documents (photo/screenshot uploads) -------------------------------
-- 'image' joins the accepted source types so Document View can render the
-- original photos with OCR highlight overlays.
alter table public.documents
    drop constraint if exists documents_source_type_check;

alter table public.documents
    add constraint documents_source_type_check
        check (source_type in ('pdf', 'txt', 'url', 'docx', 'image'));

-- -- explicit grants (Batch 12/011 convention) ---------------------------------
-- Table-level grants cover the new columns for every role; re-running is safe.
grant select, insert, update, delete on public.document_pages to anon, authenticated, service_role;

-- -- RLS -----------------------------------------------------------------------
-- No new policies: `document_pages` already enforces owner scoping through the
-- 011 `document_pages_own` policy (row-scoped, inherited from the parent
-- document's user_id), which covers the new columns automatically. The
-- backend connects with the service-role key and bypasses RLS by design.