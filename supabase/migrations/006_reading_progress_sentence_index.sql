-- Sentence-level resume: position inside the current page.
--
-- ``sentence_index`` is the 0-based index of the sentence within the page
-- named by ``current_page``. Older deployments simply omit the column; the API
-- retries progress upserts without it.

alter table public.reading_progress
    add column if not exists sentence_index integer not null default 0;

do $$
begin
    if not exists (
        select 1
        from pg_constraint
        where conname = 'reading_progress_sentence_index_check'
    ) then
        alter table public.reading_progress
            add constraint reading_progress_sentence_index_check
            check (sentence_index >= 0);
    end if;
end
$$;
