-- Public bucket for zero-shot voice reference clips and previews.
-- The backend uploads with the service role key; public read keeps preview
-- URLs simple for the web/mobile clients.

insert into storage.buckets (id, name, public)
values ('voice-samples', 'voice-samples', true)
on conflict (id) do update set public = true;
