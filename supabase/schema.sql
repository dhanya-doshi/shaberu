-- Shaberu schema (idempotent).
--
-- Safe to run repeatedly against an existing project: every object is created
-- with IF NOT EXISTS and every later column is added with ADD COLUMN IF NOT
-- EXISTS. The migrations in supabase/migrations remain the historical record;
-- this file is the single "make my database current" script.

create extension if not exists vector;
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- documents
-- ---------------------------------------------------------------------------
create table if not exists public.documents (
    id uuid primary key default gen_random_uuid(),
    title text not null,
    source_type text not null check (source_type in ('pdf', 'txt', 'url')),
    source_url text,
    total_pages integer not null default 0 check (total_pages >= 0),
    created_at timestamptz not null default now()
);

-- Columns introduced by later migrations. ``source_type`` is part of the base
-- table but is listed here so an older/hand-made table is repaired too.
alter table public.documents
    add column if not exists source_type text,
    add column if not exists user_id uuid,
    add column if not exists guest_id uuid,
    add column if not exists word_count integer not null default 0,
    add column if not exists last_opened_at timestamptz,
    add column if not exists toc jsonb not null default '[]'::jsonb,
    add column if not exists pdf_path text,
    add column if not exists cover_path text,
    add column if not exists storage_path text,
    add column if not exists file_available boolean not null default false,
    add column if not exists updated_at timestamptz not null default now();

-- Word documents and photo (image) documents join the source types accepted
-- by the parser / client-side OCR flow (migration 014).
alter table public.documents
    drop constraint if exists documents_source_type_check;
alter table public.documents
    add constraint documents_source_type_check
        check (source_type in ('pdf', 'txt', 'url', 'docx', 'image'));

create index if not exists documents_created_at_idx
    on public.documents (created_at desc);
create index if not exists documents_updated_at_idx
    on public.documents (updated_at desc);
create index if not exists documents_user_created_idx
    on public.documents (user_id, created_at desc);
create index if not exists documents_guest_created_idx
    on public.documents (guest_id, created_at desc);
create index if not exists documents_last_opened_idx
    on public.documents (last_opened_at desc);

-- ---------------------------------------------------------------------------
-- document_pages
-- ---------------------------------------------------------------------------
create table if not exists public.document_pages (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references public.documents (id) on delete cascade,
    page_number integer not null check (page_number >= 1),
    content text not null,
    unique (document_id, page_number)
);

create index if not exists document_pages_document_id_idx
    on public.document_pages (document_id, page_number);

-- Batch 18 (migration 014): on-device OCR metadata. All nullable and
-- additive; ``ocr_source`` defaults to 'none' for native-text pages. The
-- table-level grants and the ``document_pages_own`` RLS policy further below
-- cover these columns automatically (row-scoped via the parent document).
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

-- ---------------------------------------------------------------------------
-- document_chunks (768-dim embeddings for gemini-embedding-001)
-- ---------------------------------------------------------------------------
create table if not exists public.document_chunks (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references public.documents (id) on delete cascade,
    page_number integer not null check (page_number >= 1),
    chunk_text text not null,
    embedding vector(768),
    created_at timestamptz not null default now()
);

create index if not exists document_chunks_document_id_idx
    on public.document_chunks (document_id, page_number);

-- HNSW index for cosine similarity search. Requires pgvector >= 0.5.0.
create index if not exists document_chunks_embedding_hnsw_idx
    on public.document_chunks
    using hnsw (embedding vector_cosine_ops)
    with (m = 16, ef_construction = 64);

-- ---------------------------------------------------------------------------
-- reading_progress
-- ---------------------------------------------------------------------------
create table if not exists public.reading_progress (
    document_id uuid primary key references public.documents (id) on delete cascade,
    current_page integer not null default 1 check (current_page >= 1),
    current_paragraph integer not null default 0 check (current_paragraph >= 0),
    sentence_index integer not null default 0 check (sentence_index >= 0),
    updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- document_highlights
-- ---------------------------------------------------------------------------
create table if not exists public.document_highlights (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references public.documents (id) on delete cascade,
    page_number integer not null check (page_number >= 1),
    text text not null,
    color text not null default 'yellow'
        check (color in ('yellow', 'blue', 'green', 'pink', 'purple')),
    offsets jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);

create index if not exists document_highlights_document_id_idx
    on public.document_highlights (document_id, created_at);

-- ---------------------------------------------------------------------------
-- document_bookmarks
-- ---------------------------------------------------------------------------
create table if not exists public.document_bookmarks (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references public.documents (id) on delete cascade,
    page_number integer not null check (page_number >= 1),
    label text not null default '',
    created_at timestamptz not null default now(),
    unique (document_id, page_number)
);

create index if not exists document_bookmarks_document_id_idx
    on public.document_bookmarks (document_id, page_number);

-- ---------------------------------------------------------------------------
-- voice_profiles
-- ---------------------------------------------------------------------------
create table if not exists public.voice_profiles (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    engine text not null,
    voice_id text not null,
    reference_audio_url text,
    language text not null default 'en'
);

create index if not exists voice_profiles_engine_idx
    on public.voice_profiles (engine);

-- ---------------------------------------------------------------------------
-- chat_messages
-- ---------------------------------------------------------------------------
create table if not exists public.chat_messages (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references public.documents (id) on delete cascade,
    role text not null check (role in ('system', 'user', 'assistant')),
    content text not null,
    created_at timestamptz not null default now()
);

create index if not exists chat_messages_document_id_idx
    on public.chat_messages (document_id, created_at);

-- ---------------------------------------------------------------------------
-- usage_sessions (active/passive listening and reading telemetry)
-- ---------------------------------------------------------------------------
create table if not exists public.usage_sessions (
    id uuid primary key default gen_random_uuid(),
    user_id uuid,
    guest_id uuid,
    document_id uuid references public.documents (id) on delete set null,
    mode text not null check (mode in ('active', 'passive')),
    seconds integer not null check (seconds > 0),
    words_processed integer not null default 0 check (words_processed >= 0),
    recorded_at timestamptz not null default now()
);

create index if not exists usage_sessions_user_recorded_idx
    on public.usage_sessions (user_id, recorded_at desc);
create index if not exists usage_sessions_guest_recorded_idx
    on public.usage_sessions (guest_id, recorded_at desc);
create index if not exists usage_sessions_document_recorded_idx
    on public.usage_sessions (document_id, recorded_at desc);
create index if not exists usage_sessions_recorded_idx
    on public.usage_sessions (recorded_at desc);

-- ---------------------------------------------------------------------------
-- updated_at maintenance for reading_progress
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists reading_progress_set_updated_at on public.reading_progress;
create trigger reading_progress_set_updated_at
    before update on public.reading_progress
    for each row
    execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Vector search helper used by the backend (cosine similarity).
-- ---------------------------------------------------------------------------
create or replace function public.match_document_chunks(
    p_document_id uuid,
    p_query_embedding vector(768),
    p_match_count integer default 8
)
returns table (
    id uuid,
    page_number integer,
    chunk_text text,
    similarity double precision
)
language sql
stable
as $$
    select
        c.id,
        c.page_number,
        c.chunk_text,
        1 - (c.embedding <=> p_query_embedding) as similarity
    from public.document_chunks c
    where c.document_id = p_document_id
      and c.embedding is not null
    order by c.embedding <=> p_query_embedding
    limit least(greatest(p_match_count, 1), 50);
$$;

-- ---------------------------------------------------------------------------
-- voice sample bucket
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('voice-samples', 'voice-samples', true)
on conflict (id) do update set public = true;

-- Original PDFs rendered by the reader (private bucket, 50 MB Free-tier cap).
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

update public.documents
set storage_path = pdf_path
where storage_path is null
  and pdf_path is not null;

update public.documents
set file_available = true
where file_available = false
  and coalesce(storage_path, pdf_path) is not null;

-- ---------------------------------------------------------------------------
-- storage.objects policies for the private ``documents`` bucket (migration
-- 013). Objects live at ``{owner_id}/{document_id}.pdf``; only the owner's
-- folder or the backend's service_role key may touch them.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- Explicit grants + row level security (see migrations/011_rls_grants.sql).
--
-- The backend uses the service_role key, which bypasses RLS, and the web
-- client never queries these tables directly, so these policies are pure
-- defense in depth: they key access on auth.uid() = user_id so a leaked
-- anon/authenticated key cannot touch another user's library. Idempotent.
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on public.documents to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_pages to anon, authenticated, service_role;
grant select, insert, update, delete on public.reading_progress to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_bookmarks to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_highlights to anon, authenticated, service_role;
grant select, insert, update, delete on public.usage_sessions to anon, authenticated, service_role;
grant select, insert, update, delete on public.chat_messages to anon, authenticated, service_role;

alter table public.documents enable row level security;
alter table public.document_pages enable row level security;
alter table public.reading_progress enable row level security;
alter table public.document_bookmarks enable row level security;
alter table public.document_highlights enable row level security;
alter table public.usage_sessions enable row level security;
alter table public.chat_messages enable row level security;

drop policy if exists documents_select_own on public.documents;
create policy documents_select_own on public.documents
    for select to authenticated using (auth.uid() = user_id);
drop policy if exists documents_insert_own on public.documents;
create policy documents_insert_own on public.documents
    for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists documents_update_own on public.documents;
create policy documents_update_own on public.documents
    for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists documents_delete_own on public.documents;
create policy documents_delete_own on public.documents
    for delete to authenticated using (auth.uid() = user_id);

drop policy if exists usage_sessions_select_own on public.usage_sessions;
create policy usage_sessions_select_own on public.usage_sessions
    for select to authenticated using (auth.uid() = user_id);
drop policy if exists usage_sessions_insert_own on public.usage_sessions;
create policy usage_sessions_insert_own on public.usage_sessions
    for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists usage_sessions_update_own on public.usage_sessions;
create policy usage_sessions_update_own on public.usage_sessions
    for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists usage_sessions_delete_own on public.usage_sessions;
create policy usage_sessions_delete_own on public.usage_sessions
    for delete to authenticated using (auth.uid() = user_id);

drop policy if exists document_pages_own on public.document_pages;
create policy document_pages_own on public.document_pages
    for all to authenticated
    using (exists (select 1 from public.documents d where d.id = document_pages.document_id and d.user_id = auth.uid()))
    with check (exists (select 1 from public.documents d where d.id = document_pages.document_id and d.user_id = auth.uid()));

drop policy if exists reading_progress_own on public.reading_progress;
create policy reading_progress_own on public.reading_progress
    for all to authenticated
    using (exists (select 1 from public.documents d where d.id = reading_progress.document_id and d.user_id = auth.uid()))
    with check (exists (select 1 from public.documents d where d.id = reading_progress.document_id and d.user_id = auth.uid()));

drop policy if exists document_bookmarks_own on public.document_bookmarks;
create policy document_bookmarks_own on public.document_bookmarks
    for all to authenticated
    using (exists (select 1 from public.documents d where d.id = document_bookmarks.document_id and d.user_id = auth.uid()))
    with check (exists (select 1 from public.documents d where d.id = document_bookmarks.document_id and d.user_id = auth.uid()));

drop policy if exists document_highlights_own on public.document_highlights;
create policy document_highlights_own on public.document_highlights
    for all to authenticated
    using (exists (select 1 from public.documents d where d.id = document_highlights.document_id and d.user_id = auth.uid()))
    with check (exists (select 1 from public.documents d where d.id = document_highlights.document_id and d.user_id = auth.uid()));

drop policy if exists chat_messages_own on public.chat_messages;
create policy chat_messages_own on public.chat_messages
    for all to authenticated
    using (exists (select 1 from public.documents d where d.id = chat_messages.document_id and d.user_id = auth.uid()))
    with check (exists (select 1 from public.documents d where d.id = chat_messages.document_id and d.user_id = auth.uid()));

-- ---------------------------------------------------------------------------
-- Grants + RLS for voice_profiles and document_chunks (see
-- migrations/012_voice_chunk_grants_rls.sql).
--
-- voice_profiles is backend-only (service_role, BYPASSRLS): RLS is enabled
-- with no permissive policy so anon/authenticated are default-deny on direct
-- client access. document_chunks is scoped through its parent document.
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on public.voice_profiles to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_chunks to anon, authenticated, service_role;

alter table public.voice_profiles enable row level security;

alter table public.document_chunks enable row level security;

drop policy if exists document_chunks_own on public.document_chunks;
create policy document_chunks_own on public.document_chunks
    for all to authenticated
    using (exists (select 1 from public.documents d where d.id = document_chunks.document_id and d.user_id = auth.uid()))
    with check (exists (select 1 from public.documents d where d.id = document_chunks.document_id and d.user_id = auth.uid()));
