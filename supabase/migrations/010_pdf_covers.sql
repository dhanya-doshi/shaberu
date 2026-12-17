-- WebP first-page covers rendered from uploaded PDFs.
--
-- ``cover_path`` points at the object inside the ``documents`` Storage bucket
-- (``covers/{document_id}.webp``). Older PDFs without a stored cover are
-- rendered client-side and cached in IndexedDB.

alter table public.documents
    add column if not exists cover_path text;

insert into storage.buckets (id, name, public)
values ('documents', 'documents', true)
on conflict (id) do update set public = true;
