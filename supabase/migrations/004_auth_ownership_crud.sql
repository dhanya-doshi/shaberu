-- Accounts, guest ownership and dashboard CRUD.
--
-- Documents belong to exactly one signed-in user or one persistent guest.
-- Signing in migrates guest rows to the new user_id (guest_id becomes null).
-- Deleting a document cascades to pages, chunks, progress and chat history.

alter table public.documents
    add column if not exists user_id uuid,
    add column if not exists guest_id uuid,
    add column if not exists last_opened_at timestamptz;

-- Word documents join the source types accepted by the parser.
alter table public.documents
    drop constraint if exists documents_source_type_check;
alter table public.documents
    add constraint documents_source_type_check
        check (source_type in ('pdf', 'txt', 'url', 'docx'));

create index if not exists documents_user_created_idx
    on public.documents (user_id, created_at desc);

create index if not exists documents_guest_created_idx
    on public.documents (guest_id, created_at desc);

create index if not exists documents_last_opened_idx
    on public.documents (last_opened_at desc);

-- Existing pre-auth rows keep null user_id and guest_id. To keep a library that
-- was created before accounts existed, assign it once to the intended account:
--
--   update public.documents
--   set user_id = '<auth-user-uuid>'
--   where user_id is null and guest_id is null;
