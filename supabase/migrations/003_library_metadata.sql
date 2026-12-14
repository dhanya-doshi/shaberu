-- Lightweight library metadata.
-- The library grid only needs small columns; these keep the list query fast
-- and let the UI show reading size without touching document_pages text.

alter table public.documents
    add column if not exists word_count integer not null default 0
        check (word_count >= 0),
    add column if not exists updated_at timestamptz not null default now();

create index if not exists documents_updated_at_idx
    on public.documents (updated_at desc);

-- Backfill existing rows once so old documents already show a word count.
update public.documents as d
set word_count = coalesce(
    (
        select sum(
            coalesce(
                array_length(
                    regexp_split_to_array(nullif(trim(p.content), ''), '\s+'),
                    1
                ),
                0
            )
        )
        from public.document_pages as p
        where p.document_id = d.id
    ),
    0
)
where d.word_count = 0;
