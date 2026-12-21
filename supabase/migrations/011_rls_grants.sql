-- ---------------------------------------------------------------------------
-- 011: explicit grants + row level security (defense in depth).
--
-- Why this is safe:
--   * The backend connects with the SUPABASE_SERVICE_ROLE_KEY. ``service_role``
--     bypasses row level security, so every ingestion / library / progress /
--     chat path keeps working exactly as before.
--   * The web client never queries these tables directly — it talks to the
--     FastAPI backend only. Supabase is used for auth (session) alone.
--
-- What this adds:
--   * Explicit column-level grants for anon / authenticated / service_role so
--     the intended privileges are visible and survive a project that was
--     hand-made without Supabase's default privileges.
--   * RLS enabled on the seven user-owned tables, with policies keyed on
--     ``auth.uid() = user_id``. Even if an anon/authenticated key leaked, it
--     could not read or mutate another user's library. Child tables inherit
--     ownership from their parent ``documents`` row.
--
-- Idempotent: grants are re-runnable, RLS is enabled conditionally, and every
-- policy is dropped before it is recreated.
-- ---------------------------------------------------------------------------

-- -- grants ------------------------------------------------------------------
grant select, insert, update, delete on public.documents to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_pages to anon, authenticated, service_role;
grant select, insert, update, delete on public.reading_progress to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_bookmarks to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_highlights to anon, authenticated, service_role;
grant select, insert, update, delete on public.usage_sessions to anon, authenticated, service_role;
grant select, insert, update, delete on public.chat_messages to anon, authenticated, service_role;

-- -- enable RLS --------------------------------------------------------------
alter table public.documents enable row level security;
alter table public.document_pages enable row level security;
alter table public.reading_progress enable row level security;
alter table public.document_bookmarks enable row level security;
alter table public.document_highlights enable row level security;
alter table public.usage_sessions enable row level security;
alter table public.chat_messages enable row level security;

-- -- documents: an authenticated user manages exactly their own rows ---------
drop policy if exists documents_select_own on public.documents;
create policy documents_select_own on public.documents
    for select to authenticated
    using (auth.uid() = user_id);

drop policy if exists documents_insert_own on public.documents;
create policy documents_insert_own on public.documents
    for insert to authenticated
    with check (auth.uid() = user_id);

drop policy if exists documents_update_own on public.documents;
create policy documents_update_own on public.documents
    for update to authenticated
    using (auth.uid() = user_id)
    with check (auth.uid() = user_id);

drop policy if exists documents_delete_own on public.documents;
create policy documents_delete_own on public.documents
    for delete to authenticated
    using (auth.uid() = user_id);

-- -- usage_sessions: keyed on the row's own user_id --------------------------
drop policy if exists usage_sessions_select_own on public.usage_sessions;
create policy usage_sessions_select_own on public.usage_sessions
    for select to authenticated
    using (auth.uid() = user_id);

drop policy if exists usage_sessions_insert_own on public.usage_sessions;
create policy usage_sessions_insert_own on public.usage_sessions
    for insert to authenticated
    with check (auth.uid() = user_id);

drop policy if exists usage_sessions_update_own on public.usage_sessions;
create policy usage_sessions_update_own on public.usage_sessions
    for update to authenticated
    using (auth.uid() = user_id)
    with check (auth.uid() = user_id);

drop policy if exists usage_sessions_delete_own on public.usage_sessions;
create policy usage_sessions_delete_own on public.usage_sessions
    for delete to authenticated
    using (auth.uid() = user_id);

-- -- child tables: ownership inherited from the parent document --------------
drop policy if exists document_pages_own on public.document_pages;
create policy document_pages_own on public.document_pages
    for all to authenticated
    using (exists (
        select 1 from public.documents d
        where d.id = document_pages.document_id and d.user_id = auth.uid()
    ))
    with check (exists (
        select 1 from public.documents d
        where d.id = document_pages.document_id and d.user_id = auth.uid()
    ));

drop policy if exists reading_progress_own on public.reading_progress;
create policy reading_progress_own on public.reading_progress
    for all to authenticated
    using (exists (
        select 1 from public.documents d
        where d.id = reading_progress.document_id and d.user_id = auth.uid()
    ))
    with check (exists (
        select 1 from public.documents d
        where d.id = reading_progress.document_id and d.user_id = auth.uid()
    ));

drop policy if exists document_bookmarks_own on public.document_bookmarks;
create policy document_bookmarks_own on public.document_bookmarks
    for all to authenticated
    using (exists (
        select 1 from public.documents d
        where d.id = document_bookmarks.document_id and d.user_id = auth.uid()
    ))
    with check (exists (
        select 1 from public.documents d
        where d.id = document_bookmarks.document_id and d.user_id = auth.uid()
    ));

drop policy if exists document_highlights_own on public.document_highlights;
create policy document_highlights_own on public.document_highlights
    for all to authenticated
    using (exists (
        select 1 from public.documents d
        where d.id = document_highlights.document_id and d.user_id = auth.uid()
    ))
    with check (exists (
        select 1 from public.documents d
        where d.id = document_highlights.document_id and d.user_id = auth.uid()
    ));

drop policy if exists chat_messages_own on public.chat_messages;
create policy chat_messages_own on public.chat_messages
    for all to authenticated
    using (exists (
        select 1 from public.documents d
        where d.id = chat_messages.document_id and d.user_id = auth.uid()
    ))
    with check (exists (
        select 1 from public.documents d
        where d.id = chat_messages.document_id and d.user_id = auth.uid()
    ));
