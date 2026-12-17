-- Active/passive listening and reading telemetry for usage analytics.
-- Intervals are written by the playback/reader heartbeats with the caller's
-- user_id or guest_id so dashboards stay scoped to one library.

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
