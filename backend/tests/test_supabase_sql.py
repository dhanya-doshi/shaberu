"""SQL migration regressions for the "documents disappeared" hardening.

Every public table must keep explicit role grants AND row level security so a
leaked anon/authenticated key cannot touch any library data. Migration 011
covers the seven library tables; migration 012 extends the same treatment to
voice_profiles (backend-managed, default-deny) and document_chunks (parent-
scoped). These tests read the SQL files directly so a future migration that
adds a table without grants fails CI instead of shipping a hole.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

SUPABASE_DIR = Path(__file__).resolve().parents[2] / "supabase"

# The seven library tables from the persistence spec plus the two
# backend-managed tables covered by migration 012.
REQUIRED_TABLES = [
    "documents",
    "document_pages",
    "reading_progress",
    "document_bookmarks",
    "document_highlights",
    "usage_sessions",
    "chat_messages",
    "voice_profiles",
    "document_chunks",
]


def _read_migrations() -> str:
    parts = []
    for name in (
        "011_rls_grants.sql",
        "012_voice_chunk_grants_rls.sql",
        "013_private_pdf_storage.sql",
    ):
        path = SUPABASE_DIR / "migrations" / name
        assert path.exists(), f"missing migration file {path}"
        parts.append(path.read_text(encoding="utf-8"))
    return "\n".join(parts)


MIGRATIONS = _read_migrations()
SCHEMA = (SUPABASE_DIR / "schema.sql").read_text(encoding="utf-8")


def _grant_pattern(table: str) -> re.Pattern[str]:
    return re.compile(
        rf"grant\s+[^;]*?\bon\s+public\.{re.escape(table)}\s+to\s+"
        r"anon,\s*authenticated,\s*service_role\s*;",
        re.IGNORECASE | re.DOTALL,
    )


def _rls_pattern(table: str) -> re.Pattern[str]:
    return re.compile(
        rf"alter\s+table\s+public\.{re.escape(table)}\s+"
        r"enable\s+row\s+level\s+security\s*;",
        re.IGNORECASE | re.DOTALL,
    )


@pytest.mark.parametrize("table", REQUIRED_TABLES)
def test_every_table_has_explicit_role_grants(table: str) -> None:
    pattern = _grant_pattern(table)
    assert pattern.search(MIGRATIONS), (
        f"migrations 011/012 must grant {table} to anon, authenticated, "
        "service_role"
    )
    assert pattern.search(SCHEMA), (
        f"schema.sql must grant {table} to anon, authenticated, service_role "
        "for fresh projects"
    )


@pytest.mark.parametrize("table", REQUIRED_TABLES)
def test_every_table_enables_rls(table: str) -> None:
    pattern = _rls_pattern(table)
    assert pattern.search(MIGRATIONS), (
        f"migrations 011/012 must enable row level security on {table}"
    )
    assert pattern.search(SCHEMA), (
        f"schema.sql must enable row level security on {table}"
    )


def test_voice_profiles_is_default_deny_for_clients() -> None:
    """voice_profiles has no ownership column; RLS must stay policy-free so
    anon/authenticated get zero rows while the service role (BYPASSRLS) keeps
    the /api/voices/clone endpoints working. A permissive policy may only be
    added once the table gains an auth.uid()-keyed ownership column."""
    policy = re.compile(
        r"create\s+policy\s+\w+\s+on\s+public\.voice_profiles\b[^;]*;",
        re.IGNORECASE | re.DOTALL,
    )
    assert not policy.search(MIGRATIONS), (
        "voice_profiles must not gain a permissive policy until it has an "
        "ownership column keyed on auth.uid()"
    )


def test_document_chunks_policy_keys_on_parent_owner() -> None:
    """document_chunks rows are scoped through their parent document, exactly
    like document_pages / document_highlights in migration 011."""
    lowered = MIGRATIONS.lower()
    marker = "create policy document_chunks_own on public.document_chunks"
    assert marker in lowered, "migration 012 must define document_chunks_own"
    segment = lowered[lowered.index(marker) : lowered.index(marker) + 700]
    assert "document_chunks.document_id" in segment
    assert "d.user_id = auth.uid()" in segment


def test_library_policies_key_on_auth_uid() -> None:
    """The seven spec tables keep auth.uid() = user_id policies (011) — a
    quick guard that a later edit cannot silently drop the keyed policies."""
    lowered = MIGRATIONS.lower()
    for table in ("documents", "usage_sessions"):
        assert "auth.uid() = user_id" in lowered, (
            f"{table} policies must key on auth.uid() = user_id"
        )
    for child in (
        "document_pages",
        "reading_progress",
        "document_bookmarks",
        "document_highlights",
        "chat_messages",
    ):
        assert f"{child}.document_id" in lowered, (
            f"{child} must be scoped through its parent document"
        )


def test_private_pdf_bucket_and_storage_columns() -> None:
    """Migration 013 makes the bucket private, caps objects at 50 MB, and
    records storage_path + file_available on documents."""
    bucket_pattern = re.compile(
        r"insert\s+into\s+storage\.buckets[^;]*'documents'[^;]*;",
        re.IGNORECASE | re.DOTALL,
    )
    for sql in (MIGRATIONS, SCHEMA):
        lowered = sql.lower()
        assert "storage_path" in lowered
        assert "file_available" in lowered
        assert "52428800" in lowered
        assert "file_size_limit" in lowered
        matches = bucket_pattern.findall(sql)
        assert matches, "missing documents bucket definition"
        bucket_block = matches[-1].lower()
        assert "false" in bucket_block, "documents bucket must be private"
        assert ", true" not in bucket_block, "documents bucket must not be public"


def test_storage_objects_policies_scoped_to_owner_or_service_role() -> None:
    lowered = MIGRATIONS.lower()
    for action in ("select", "insert", "update", "delete"):
        marker = f"create policy shaberu_documents_storage_{action} on storage.objects"
        assert marker in lowered, f"missing storage.objects {action} policy"
    assert "auth.role() = 'service_role'" in lowered
    assert "storage.foldername(name)" in lowered
    assert "bucket_id = 'documents'" in lowered