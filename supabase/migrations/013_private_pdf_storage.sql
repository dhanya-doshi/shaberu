-- Shaberu migration 013 — permanent private PDF storage.
--
-- Original PDFs must survive Render free-tier restarts. They are now written
-- synchronously to the private ``documents`` bucket at
-- ``documents/{owner_id}/{document_id}.pdf`` (Supabase's 50 MB Free-tier
-- single-file limit is enforced below and by the API), and the ``documents``
-- row records ``storage_path`` + ``file_available``.
--
-- Idempotent: safe to re-run on existing and fresh projects.

-- -- documents: explicit file location + availability ------------------------
alter table public.documents
    add column if not exists storage_path text,
    add column if not exists file_available boolean not null default false;

update public.documents
set storage_path = pdf_path
where storage_path is null
  and pdf_path is not null;

update public.documents
set file_available = true
where file_available = false
  and coalesce(storage_path, pdf_path) is not null;

-- -- private bucket with the Free-tier 50 MB single-file ceiling --------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
    'documents',
    'documents',
    false,
    52428800,
    array['application/pdf', 'image/webp']
)
on conflict (id) do update
set public = false,
    file_size_limit = 52428800,
    allowed_mime_types = array['application/pdf', 'image/webp'];

-- -- explicit grants on every application table -------------------------------
grant select, insert, update, delete on public.documents to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_pages to anon, authenticated, service_role;
grant select, insert, update, delete on public.reading_progress to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_bookmarks to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_highlights to anon, authenticated, service_role;
grant select, insert, update, delete on public.usage_sessions to anon, authenticated, service_role;
grant select, insert, update, delete on public.chat_messages to anon, authenticated, service_role;
grant select, insert, update, delete on public.voice_profiles to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_chunks to anon, authenticated, service_role;

-- -- storage.objects policies: owner folder or service_role only --------------
-- Objects for signed-in users live under ``{user_id}/{document_id}.pdf``;
-- guest uploads live under ``{guest_id}/{document_id}.pdf``. The backend uses
-- the service_role key (which bypasses RLS) and hands browsers short-lived
-- signed URLs, so direct object access stays default-deny for everyone else.
drop policy if exists shaberu_documents_storage_select on storage.objects;
create policy shaberu_documents_storage_select on storage.objects
    for select to authenticated, service_role
    using (
        bucket_id = 'documents'
        and (
            auth.role() = 'service_role'
            or (storage.foldername(name))[1] = auth.uid()::text
            or owner = auth.uid()
        )
    );

drop policy if exists shaberu_documents_storage_insert on storage.objects;
create policy shaberu_documents_storage_insert on storage.objects
    for insert to authenticated, service_role
    with check (
        bucket_id = 'documents'
        and (
            auth.role() = 'service_role'
            or (storage.foldername(name))[1] = auth.uid()::text
        )
    );

drop policy if exists shaberu_documents_storage_update on storage.objects;
create policy shaberu_documents_storage_update on storage.objects
    for update to authenticated, service_role
    using (
        bucket_id = 'documents'
        and (
            auth.role() = 'service_role'
            or (storage.foldername(name))[1] = auth.uid()::text
            or owner = auth.uid()
        )
    )
    with check (
        bucket_id = 'documents'
        and (
            auth.role() = 'service_role'
            or (storage.foldername(name))[1] = auth.uid()::text
        )
    );

drop policy if exists shaberu_documents_storage_delete on storage.objects;
create policy shaberu_documents_storage_delete on storage.objects
    for delete to authenticated, service_role
    using (
        bucket_id = 'documents'
        and (
            auth.role() = 'service_role'
            or (storage.foldername(name))[1] = auth.uid()::text
            or owner = auth.uid()
        )
    );
