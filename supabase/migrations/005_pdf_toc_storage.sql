-- Original PDF storage and embedded outline support for the reader.
--
-- ``toc`` holds the PDF outline as ``[{ "title", "page", "level" }]`` and
-- ``pdf_path`` points at the object inside the ``documents`` Storage bucket.

alter table public.documents
    add column if not exists toc jsonb not null default '[]'::jsonb,
    add column if not exists pdf_path text;

insert into storage.buckets (id, name, public)
values ('documents', 'documents', true)
on conflict (id) do update set public = true;
