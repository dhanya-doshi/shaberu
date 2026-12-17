-- Structured semantic extraction storage for document pages.
-- Older deployments can omit these columns; ingestion retries without them.

alter table public.document_pages
    add column if not exists blocks jsonb;

alter table public.document_pages
    add column if not exists clean_html text;

alter table public.document_pages
    add column if not exists markdown text;
