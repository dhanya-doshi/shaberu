-- Shaberu migration 012 — explicit grants + row level security for the two
-- tables migration 011 did not cover:
--
--   * voice_profiles — cloned-voice profiles, managed exclusively by the
--     backend's service_role client (SUPABASE_SERVICE_ROLE_KEY). The table
--     has no ownership column, so RLS is enabled with NO permissive policy:
--     direct anon/authenticated client access becomes default-deny, while the
--     service role (BYPASSRLS) keeps the /api/voices/clone endpoints working.
--   * document_chunks — 768-dim embeddings scoped through their parent
--     document, the same pattern 011 uses for document_pages /
--     document_highlights. The match_document_chunks() RPC is not
--     SECURITY DEFINER, so anon/authenticated calls are filtered by the same
--     policy; the backend's service-role rpc bypasses RLS as usual.
--
-- Idempotent: safe to re-run on existing and fresh projects.

grant select, insert, update, delete on public.voice_profiles to anon, authenticated, service_role;
grant select, insert, update, delete on public.document_chunks to anon, authenticated, service_role;

alter table public.voice_profiles enable row level security;

alter table public.document_chunks enable row level security;

drop policy if exists document_chunks_own on public.document_chunks;
create policy document_chunks_own on public.document_chunks
    for all to authenticated
    using (exists (select 1 from public.documents d where d.id = document_chunks.document_id and d.user_id = auth.uid()))
    with check (exists (select 1 from public.documents d where d.id = document_chunks.document_id and d.user_id = auth.uid()));