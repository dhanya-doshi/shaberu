-- Reader annotations: multi-color highlights and page bookmarks.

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
