"""Voice catalog and zero-shot voice cloning.

Shaberu's neural narration runs **client-side** in the browser on the
Apache-2.0 licensed `Kokoro-82M` v1.0 model (see
``docs/THIRD_PARTY_NOTICES.md``), with the native Web Speech API for locales
Kokoro does not ship, as an explicit opt-in, and as a visibly reported
last-resort fallback. The backend no longer proxies any scraped or trademarked
TTS service; it serves the curated, copyright-clean voice catalog below and,
optionally, zero-shot cloning through a configurable Hugging Face Space.
"""

from __future__ import annotations

import hashlib
import logging
import math
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Any

import httpx
from mutagen import File as MutagenFile
from supabase import Client

from app.config import get_settings
from app.services.memory import get_supabase_client

logger = logging.getLogger(__name__)

# Cloned-voice previews are returned by the Hugging Face Space as MP3.
MP3_MEDIA_TYPE = "audio/mpeg"

MIN_CLIP_SECONDS = 10.0
MAX_CLIP_SECONDS = 30.0
MAX_CLIP_BYTES = 15 * 1024 * 1024
MAX_TEXT_CHARS = 5000

# Accepted reference-clip extensions. M4A/AAC is included because it is the
# default recording format on iOS/many phones; mutagen reads its duration and
# the cloning Space accepts the same ISO-BMFF container as MP3.
CLIP_SUFFIXES = {".wav", ".mp3", ".m4a"}
# MIME type stored alongside each accepted reference-clip extension.
CLIP_CONTENT_TYPES = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
}
DEFAULT_PREVIEW_TEXT = (
    "Hello! This is how my cloned voice sounds when reading your documents."
)

# The exact environment variables the cloning Space depends on. Surfaced
# verbatim by ``GET /api/voices/clone/status`` so the UI can tell the user
# precisely what the backend is missing instead of faking a successful clone.
CLONING_SPACE_ENV_VAR = "HF_VOICE_SPACE"
CLONING_API_ENV_VAR = "HF_VOICE_API"

APACHE_2_0 = "Apache-2.0"
ON_DEVICE_LICENSE = "On-device"

# Every real voice id shipped by `onnx-community/Kokoro-82M-v1.0-ONNX`.
# Ids encode language + speaker gender in the first two characters: language
# letter (a American English, b British English, e Spanish, f French, h Hindi,
# i Italian, j Japanese, p Brazilian Portuguese, z Mandarin Chinese) followed
# by `f` (female) or `m` (male). Keep in sync with
# `frontend/lib/voices.ts` (`KOKORO_MODEL_VOICES`).
KOKORO_MODEL_VOICES = frozenset(
    {
        # American English
        "af_alloy",
        "af_aoede",
        "af_bella",
        "af_heart",
        "af_jessica",
        "af_kore",
        "af_nicole",
        "af_nova",
        "af_river",
        "af_sarah",
        "af_sky",
        "am_adam",
        "am_echo",
        "am_eric",
        "am_fenrir",
        "am_liam",
        "am_michael",
        "am_onyx",
        "am_puck",
        "am_santa",
        # British English
        "bf_alice",
        "bf_emma",
        "bf_isabella",
        "bf_lily",
        "bm_daniel",
        "bm_fable",
        "bm_george",
        "bm_lewis",
        # Spanish
        "ef_dora",
        "em_alex",
        "em_santa",
        # French
        "ff_siwis",
        # Hindi
        "hf_alpha",
        "hf_beta",
        "hm_omega",
        "hm_psi",
        # Italian
        "if_sara",
        "im_nicola",
        # Japanese
        "jf_alpha",
        "jf_gongitsune",
        "jf_nezumi",
        "jf_tebukuro",
        "jm_kumo",
        # Brazilian Portuguese
        "pf_dora",
        "pm_alex",
        "pm_santa",
        # Mandarin Chinese
        "zf_xiaobei",
        "zf_xiaoni",
        "zf_xiaoxiao",
        "zf_xiaoyi",
        "zm_yunjian",
        "zm_yunxi",
        "zm_yunxia",
        "zm_yunyang",
    }
)


def kokoro_voice_gender(voice: str) -> str:
    """Derive a Kokoro-82M v1.0 voice's gender strictly from its model id.

    ``voice_id[1] == "f"`` is female; ``"m"`` is male. Substring matching is
    never used, so ``"female"`` can never be mistaken for ``"male"``. Unknown
    ids raise instead of falling back to a default gender.
    """
    normalized = (voice or "").strip().lower()
    if normalized not in KOKORO_MODEL_VOICES:
        raise TTSError(f"Unknown Kokoro-82M v1.0 voice id: {voice!r}.")
    return "Female" if normalized[1] == "f" else "Male"


class TTSError(ValueError):
    """Raised when a voice request cannot be fulfilled."""


@dataclass(frozen=True)
class VoicePreset:
    """A curated, copyright-clean Shaberu voice preset.

    ``voice`` is the underlying engine voice identifier: a Kokoro-82M voice id
    (Apache-2.0, e.g. ``af_heart``) for ``engine="kokoro"`` presets, or a BCP-47
    locale for ``engine="web-speech"`` device presets.
    """

    id: str
    name: str
    language: str
    gender: str
    voice: str
    description: str = ""
    engine: str = "kokoro"
    category: str = "English"
    style: str = ""
    license: str = APACHE_2_0
    kokoro_support: str = "full"
    web_speech_locales: tuple[str, ...] = ()


# Curated Shaberu presets mapped to Kokoro-82M's built-in Apache-2.0 voices
# (hexgrad/Kokoro-82M, Apache-2.0) plus on-device Web Speech extras for
# locales Kokoro does not ship (e.g. Cantonese, Indian English). Voice ids and
# names are original Shaberu creations; no trademarked TTS voice names are used.
VOICE_PRESETS: tuple[VoicePreset, ...] = (
    # -- American English (Kokoro af_/am_ voices) ---------------------------
    VoicePreset(
        id="us-ava",
        name="Ava",
        language="en-US",
        gender="Female",
        voice="af_heart",
        description="Signature Shaberu narrator — warm, steady American English.",
        category="American English",
        style="Warm",
        kokoro_support="full",
        web_speech_locales=("en-US", "en"),
    ),
    VoicePreset(
        id="us-maya",
        name="Maya",
        language="en-US",
        gender="Female",
        voice="af_bella",
        description="Bright, expressive voice for fiction and biography.",
        category="American English",
        style="Radiant",
        kokoro_support="full",
        web_speech_locales=("en-US", "en"),
    ),
    VoicePreset(
        id="us-quinn",
        name="Quinn",
        language="en-US",
        gender="Male",
        voice="am_michael",
        description="Neutral American male voice for nonfiction and study.",
        category="American English",
        style="Clear",
        kokoro_support="full",
        web_speech_locales=("en-US", "en"),
    ),
    VoicePreset(
        id="us-atlas",
        name="Atlas",
        language="en-US",
        gender="Male",
        voice="am_fenrir",
        description="Deep, grounded narration for long-form listening.",
        category="American English",
        style="Deep",
        kokoro_support="full",
        web_speech_locales=("en-US", "en"),
    ),
    # -- British English (Kokoro bf_/bm_ voices) ----------------------------
    VoicePreset(
        id="uk-isla",
        name="Isla",
        language="en-GB",
        gender="Female",
        voice="bf_emma",
        description="Polished British narrator with a crisp cadence.",
        category="British English",
        style="Polished",
        kokoro_support="full",
        web_speech_locales=("en-GB", "en"),
    ),
    VoicePreset(
        id="uk-lyra",
        name="Lyra",
        language="en-GB",
        gender="Female",
        voice="bf_isabella",
        description="Crisp, articulate British English for dense material.",
        category="British English",
        style="Crisp",
        kokoro_support="full",
        web_speech_locales=("en-GB", "en"),
    ),
    VoicePreset(
        id="uk-arthur",
        name="Arthur",
        language="en-GB",
        gender="Male",
        voice="bm_george",
        description="Measured British narration, ideal for audiobooks.",
        category="British English",
        style="Measured",
        kokoro_support="full",
        web_speech_locales=("en-GB", "en"),
    ),
    # -- Japanese (Kokoro jf_/jm_ voices) ------------------------------------
    VoicePreset(
        id="jp-hikari",
        name="Hikari",
        language="ja-JP",
        gender="Female",
        voice="jf_alpha",
        description="Gentle Japanese narrator mapped to Kokoro's Hikari voice.",
        category="Japanese",
        style="Gentle",
        kokoro_support="full",
        web_speech_locales=("ja-JP", "ja"),
    ),
    VoicePreset(
        id="jp-kumo",
        name="Kumo",
        language="ja-JP",
        gender="Male",
        voice="jm_kumo",
        description="Calm male Japanese voice for novels and essays.",
        category="Japanese",
        style="Calm",
        kokoro_support="full",
        web_speech_locales=("ja-JP", "ja"),
    ),
    # -- Mandarin Chinese (Kokoro zf_/zm_ voices) ----------------------------
    VoicePreset(
        id="cn-ling",
        name="Ling",
        language="zh-CN",
        gender="Female",
        voice="zf_xiaoxiao",
        description="Melodic Mandarin narrator (Mainland China).",
        category="Mandarin Chinese",
        style="Melodic",
        kokoro_support="full",
        web_speech_locales=("zh-CN", "zh"),
    ),
    VoicePreset(
        id="cn-wei",
        name="Wei",
        language="zh-CN",
        gender="Male",
        voice="zm_yunxi",
        description="Steady male Mandarin voice for study material.",
        category="Mandarin Chinese",
        style="Steady",
        kokoro_support="full",
        web_speech_locales=("zh-CN", "zh"),
    ),
    # -- Hindi (Kokoro hf_/hm_ voices) ---------------------------------------
    VoicePreset(
        id="in-tara",
        name="Tara",
        language="hi-IN",
        gender="Female",
        voice="hf_alpha",
        description="Lyrical Hindi narrator for Devanagari text.",
        category="Hindi",
        style="Lyrical",
        kokoro_support="full",
        web_speech_locales=("hi-IN", "hi"),
    ),
    VoicePreset(
        id="in-arjun",
        name="Arjun",
        language="hi-IN",
        gender="Male",
        voice="hm_omega",
        description="Grounded Hindi male voice for nonfiction.",
        category="Hindi",
        style="Grounded",
        kokoro_support="full",
        web_speech_locales=("hi-IN", "hi"),
    ),
    # -- French (Kokoro ff_ voice) -------------------------------------------
    VoicePreset(
        id="fr-celeste",
        name="Céleste",
        language="fr-FR",
        gender="Female",
        voice="ff_siwis",
        description="Elegant French narrator (France).",
        category="French",
        style="Elegant",
        kokoro_support="full",
        web_speech_locales=("fr-FR", "fr"),
    ),
    # -- Spanish (Kokoro ef_/em_ voices) -------------------------------------
    VoicePreset(
        id="es-luna",
        name="Luna",
        language="es-ES",
        gender="Female",
        voice="ef_dora",
        description="Vivid Spanish narrator for everyday reading.",
        category="Spanish",
        style="Vivid",
        kokoro_support="full",
        web_speech_locales=("es-ES", "es-419", "es-MX", "es"),
    ),
    VoicePreset(
        id="es-mateo",
        name="Mateo",
        language="es-ES",
        gender="Male",
        voice="em_alex",
        description="Natural Spanish male voice for articles and books.",
        category="Spanish",
        style="Natural",
        kokoro_support="full",
        web_speech_locales=("es-ES", "es-419", "es-MX", "es"),
    ),
    # -- On-device Web Speech extras (locales Kokoro does not ship) ----------
    VoicePreset(
        id="in-veda",
        name="Veda",
        language="en-IN",
        gender="Female",
        voice="en-IN",
        description="Indian English through your device voice engine — zero download.",
        category="Device voices",
        style="Regional",
        engine="web-speech",
        license=ON_DEVICE_LICENSE,
        kokoro_support="device",
        web_speech_locales=("en-IN", "en"),
    ),
    VoicePreset(
        id="hk-wan",
        name="Wan",
        language="zh-HK",
        gender="Female",
        voice="zh-HK",
        description="Cantonese (Hong Kong) through your device voice engine.",
        category="Device voices",
        style="Cantonese",
        engine="web-speech",
        license=ON_DEVICE_LICENSE,
        kokoro_support="device",
        web_speech_locales=("zh-HK", "zh"),
    ),
)

def _validate_catalog(presets: tuple[VoicePreset, ...]) -> None:
    """Guard catalog parity: real Kokoro v1.0 ids, full support, strict gender."""
    for preset in presets:
        if preset.engine != "kokoro":
            continue
        expected_gender = kokoro_voice_gender(preset.voice)
        if preset.gender != expected_gender:
            raise ValueError(
                f"Voice {preset.id!r} declares gender {preset.gender!r} but "
                f"Kokoro voice {preset.voice!r} is {expected_gender}."
            )
        if preset.kokoro_support != "full":
            raise ValueError(
                f"Kokoro voice {preset.id!r} must have kokoro_support='full'."
            )


_validate_catalog(VOICE_PRESETS)

PRESETS_BY_ID = {preset.id: preset for preset in VOICE_PRESETS}


def list_presets() -> tuple[VoicePreset, ...]:
    """Return the curated, copyright-clean voice presets."""
    return VOICE_PRESETS


def find_preset(voice_id: str) -> VoicePreset | None:
    """Return the preset for ``voice_id`` when it is part of the catalog."""
    return PRESETS_BY_ID.get((voice_id or "").strip())


def validate_text(text: str) -> str:
    """Ensure the text is speakable and within limits."""
    cleaned = (text or "").strip()
    if not cleaned:
        raise TTSError("A non-empty text is required.")
    if len(cleaned) > MAX_TEXT_CHARS:
        raise TTSError(f"text must be at most {MAX_TEXT_CHARS} characters.")
    return cleaned


def audio_duration(data: bytes) -> float:
    """Return the duration of a WAV/MP3 clip in seconds."""
    try:
        audio = MutagenFile(BytesIO(data))
    except Exception as exc:
        raise TTSError("Could not read the reference clip.") from exc
    if audio is None or getattr(audio, "info", None) is None:
        raise TTSError("The reference clip must be a valid WAV or MP3 file.")
    return float(audio.info.length)


def validate_reference(data: bytes, filename: str) -> None:
    """Validate a 10–30 second WAV/MP3/M4A reference clip."""
    suffix = Path(filename or "").suffix.lower()
    if suffix not in CLIP_SUFFIXES:
        raise TTSError(
            "The reference clip must be a .wav, .mp3, or .m4a file."
        )
    if not data:
        raise TTSError("The reference clip is empty.")
    if len(data) > MAX_CLIP_BYTES:
        raise TTSError("The reference clip must be smaller than 15 MB.")

    duration = audio_duration(data)
    if duration < MIN_CLIP_SECONDS or duration > MAX_CLIP_SECONDS:
        raise TTSError(
            "The reference clip must be between "
            f"{int(MIN_CLIP_SECONDS)} and {int(MAX_CLIP_SECONDS)} seconds."
        )


def clone_status() -> dict[str, Any]:
    """Honest, side-effect-free report of the cloning Space configuration.

    Reads environment configuration only — it never calls the Space — so the
    UI can poll it on mount without ever hanging a free-tier container.
    ``configured`` is true only when ``HF_VOICE_SPACE`` is set; ``message``
    names the exact env vars so a user can tell precisely what the backend is
    missing instead of being shown a fake "ready" state.
    """
    settings = get_settings()
    space = settings.hf_voice_space
    configured = bool(space)
    if configured:
        message = (
            "Voice cloning is configured: previews are generated by the "
            f"Hugging Face Space at {space} (API name {settings.hf_voice_api})."
        )
    else:
        message = (
            "Cloning Space not configured on backend. Set "
            f"{CLONING_SPACE_ENV_VAR} (and optionally {CLONING_API_ENV_VAR}) "
            "to enable zero-shot cloning. Until then the Create button stays "
            "disabled, but you can still audition your reference clip locally."
        )
    return {
        "configured": configured,
        "space": space,
        "api_name": settings.hf_voice_api,
        "storage_bucket": settings.voice_storage_bucket,
        "message": message,
    }


def _storage_object_path(public_url: str, bucket: str) -> str | None:
    """Extract the storage object path from a public Supabase object URL."""
    marker = f"/object/public/{bucket}/"
    idx = (public_url or "").find(marker)
    if idx == -1:
        return None
    path = public_url[idx + len(marker) :].split("?", 1)[0]
    return path or None


def synthesize_with_space(text: str, reference_path: Path, language: str = "en") -> bytes:
    """Synthesize speech through a configurable Hugging Face cloning Space.

    The Space is expected to accept ``(text, reference_audio, language)`` and
    return a path to generated audio.
    """
    settings = get_settings()
    if not settings.hf_voice_space:
        raise TTSError("HF_VOICE_SPACE is not configured.")

    try:
        from gradio_client import Client, handle_file
    except ImportError as exc:  # pragma: no cover - dependency is installed in CI
        raise TTSError("gradio_client is not installed.") from exc

    client = Client(settings.hf_voice_space, verbose=False)
    result = client.predict(
        text,
        handle_file(str(reference_path)),
        language,
        api_name=settings.hf_voice_api,
    )

    candidates = result if isinstance(result, (list, tuple)) else [result]
    for candidate in candidates:
        if isinstance(candidate, (str, Path)):
            path = Path(candidate)
            if path.is_file():
                return path.read_bytes()
    raise TTSError("The voice cloning Space did not return an audio file.")


SpaceSynthesizer = Callable[[str, Path, str], bytes]


class VoiceCloneService:
    """Store reference clips and synthesize zero-shot character voices."""

    def __init__(
        self,
        client: Client | None = None,
        space_synthesizer: SpaceSynthesizer | None = None,
        bucket: str | None = None,
        timeout: float | None = None,
    ) -> None:
        settings = get_settings()
        self._client = client
        self._space_synthesizer = space_synthesizer or synthesize_with_space
        self.bucket = bucket or settings.voice_storage_bucket
        self.timeout = settings.hf_voice_timeout if timeout is None else timeout
        self._bucket_ready = False

    @property
    def client(self) -> Client:
        if self._client is None:
            self._client = get_supabase_client()
        return self._client

    def create_voice(
        self,
        *,
        name: str,
        audio: bytes,
        filename: str,
        language: str = "en",
        preview_text: str | None = None,
    ) -> dict[str, Any]:
        """Store a reference clip, build a preview, and register the profile."""
        cleaned_name = (name or "").strip()
        if not cleaned_name:
            raise TTSError("A voice name is required.")
        validate_reference(audio, filename)

        suffix = Path(filename).suffix.lower()
        sample_url = self._upload(
            f"samples/{uuid.uuid4().hex}{suffix}",
            audio,
            CLIP_CONTENT_TYPES.get(suffix, "audio/mpeg"),
        )

        spoken_text = validate_text(preview_text or DEFAULT_PREVIEW_TEXT)
        preview_audio = self._build_preview(
            spoken_text,
            audio,
            suffix,
            language or "en",
        )
        preview_url = self._upload(
            f"previews/{uuid.uuid4().hex}.mp3",
            preview_audio,
            MP3_MEDIA_TYPE,
        )

        row = {
            "id": str(uuid.uuid4()),
            "name": cleaned_name,
            "engine": "gradio-space",
            "voice_id": get_settings().hf_voice_space or "huggingface-space",
            "reference_audio_url": sample_url,
            "language": language or "en",
        }
        try:
            response = self.client.table("voice_profiles").insert(row).execute()
        except Exception as exc:
            raise TTSError("Could not save the voice profile.") from exc
        profile = dict(response.data[0]) if response.data else row

        return {
            "id": str(profile.get("id", row["id"])),
            "name": cleaned_name,
            "engine": "gradio-space",
            "voice_id": row["voice_id"],
            "language": row["language"],
            "sample_url": sample_url,
            "preview_url": preview_url,
        }

    def list_cloned_voices(self) -> list[dict[str, Any]]:
        """Return every stored clone profile so the studio can list/delete them."""
        try:
            response = self.client.table("voice_profiles").select(
                "id,name,engine,voice_id,language,reference_audio_url"
            ).execute()
        except Exception as exc:
            raise TTSError("Could not list cloned voices.") from exc
        rows = response.data or []
        return [
            {
                "id": str(row.get("id") or ""),
                "name": str(row.get("name") or ""),
                "engine": str(row.get("engine") or "gradio-space"),
                "voice_id": str(row.get("voice_id") or ""),
                "language": str(row.get("language") or "en"),
                "sample_url": row.get("reference_audio_url"),
            }
            for row in rows
            if isinstance(row, dict)
        ]

    def delete_cloned_voice(self, voice_id: str) -> None:
        """Delete a clone profile and best-effort remove its stored clip.

        The ``voice_profiles`` row is the source of truth; the public Storage
        object is removed afterwards on a best-effort basis so a storage hiccup
        never blocks the delete (an orphaned clip is preferable to a 500).
        """
        clean_id = (voice_id or "").strip()
        if not clean_id:
            raise TTSError("A voice id is required.")
        try:
            response = self.client.table("voice_profiles").select(
                "id,reference_audio_url"
            ).eq("id", clean_id).execute()
        except Exception as exc:
            raise TTSError("Could not look up the cloned voice.") from exc
        rows = response.data or []
        if not rows:
            raise TTSError("That cloned voice does not exist.")

        try:
            self.client.table("voice_profiles").delete().eq("id", clean_id).execute()
        except Exception as exc:
            raise TTSError("Could not delete the cloned voice.") from exc

        reference_url = str(rows[0].get("reference_audio_url") or "")
        object_path = _storage_object_path(reference_url, self.bucket)
        if object_path:
            try:
                self.client.storage.from_(self.bucket).remove([object_path])
            except Exception:  # noqa: BLE001 - orphan cleanup is best effort
                logger.debug("Could not remove stored clip for voice %s", clean_id)

    def _build_preview(
        self,
        text: str,
        audio: bytes,
        suffix: str,
        language: str,
    ) -> bytes:
        """Synthesize the preview through the configured cloning Space.

        There is no scraped fallback engine: when the Space is unconfigured or
        fails, the request fails cleanly instead of leaking audio from an
        unofficial provider.
        """
        reference_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as handle:
                handle.write(audio)
                reference_path = Path(handle.name)

            executor = ThreadPoolExecutor(max_workers=1)
            try:
                future = executor.submit(
                    self._space_synthesizer,
                    text,
                    reference_path,
                    language,
                )
                return future.result(timeout=self.timeout)
            finally:
                executor.shutdown(wait=False, cancel_futures=True)
        except TTSError:
            raise
        except Exception as exc:
            logger.warning("Voice cloning Space failed to build a preview: %s", exc)
            raise TTSError(
                "The voice cloning Space could not generate a preview. "
                "Check HF_VOICE_SPACE and try again."
            ) from exc
        finally:
            if reference_path is not None:
                reference_path.unlink(missing_ok=True)

    def _ensure_bucket(self) -> None:
        if self._bucket_ready:
            return
        storage = self.client.storage
        try:
            storage.get_bucket(self.bucket)
        except Exception:  # noqa: BLE001 - missing bucket is expected on first use
            try:
                storage.create_bucket(self.bucket, options={"public": True})
            except Exception:  # noqa: BLE001, pragma: no cover - race or missing permission
                logger.debug("Could not create bucket %s", self.bucket)
        self._bucket_ready = True

    def _upload(self, path: str, data: bytes, content_type: str) -> str:
        self._ensure_bucket()
        try:
            bucket = self.client.storage.from_(self.bucket)
            bucket.upload(path, data, {"content-type": content_type, "upsert": "true"})
            return str(bucket.get_public_url(path))
        except Exception as exc:
            raise TTSError("Could not store the reference audio.") from exc


def get_voice_clone_service() -> VoiceCloneService:
    """FastAPI dependency returning a voice clone service."""
    return VoiceCloneService()


# ---------------------------------------------------------------------------
# Optional Cloud Neural TTS proxy (TTS_API_URL -> OpenAI-compatible server)
# ---------------------------------------------------------------------------
CLOUD_TTS_ENV_VAR = "TTS_API_URL"
CLOUD_TTS_PROVIDER = "cloud_kokoro"
CLOUD_TTS_DEFAULT_VOICE = "af_heart"
CLOUD_TTS_STATUS_TTL_SECONDS = 20.0
CLOUD_TTS_PROBE_BUDGET_SECONDS = 3.0
CLOUD_TTS_STATUS_CACHE_CONTROL = "no-store"
CLOUD_TTS_AUDIO_CACHE_CONTROL = "private, max-age=86400"
CLOUD_TTS_CACHE_MAX_ENTRIES = 48
CLOUD_TTS_CACHE_MAX_BYTES = 12 * 1024 * 1024
CLOUD_TTS_MAX_AUDIO_BYTES = 8 * 1024 * 1024


class CloudTtsUnavailable(TTSError):
    """Raised when the optional cloud TTS endpoint is unset/asleep/failing.

    The router maps this to a clean ``503`` so the frontend immediately uses
    its zero-wait browser TTS fallback instead of showing a spinner.
    """


@dataclass(frozen=True)
class CloudTtsEndpoint:
    """Resolved URLs for an OpenAI-compatible speech server."""

    base_url: str
    speech_url: str
    health_url: str
    models_url: str


def resolve_cloud_tts_endpoint(raw: str | None) -> CloudTtsEndpoint | None:
    """Accept a base URL or a full ``/v1/audio/speech`` URL without doubling."""
    value = (raw or "").strip().rstrip("/")
    if not value:
        return None
    if value.endswith("/v1/audio/speech"):
        speech_url = value
        base_url = value[: -len("/v1/audio/speech")]
    elif value.endswith("/audio/speech"):
        speech_url = value
        base_url = value[: -len("/audio/speech")]
        base_url = base_url.removesuffix("/v1")
    elif value.endswith("/v1"):
        base_url = value[: -len("/v1")]
        speech_url = f"{value}/audio/speech"
    else:
        base_url = value
        speech_url = f"{value}/v1/audio/speech"
    return CloudTtsEndpoint(
        base_url=base_url,
        speech_url=speech_url,
        health_url=f"{base_url}/health",
        models_url=f"{base_url}/v1/models",
    )


def resolve_cloud_tts_voice(voice_id: str) -> str:
    """Map a Shaberu preset id or raw Kokoro voice id to a Kokoro-82M voice id."""
    cleaned = (voice_id or "").strip()
    if not cleaned:
        raise TTSError("A voice_id is required.")
    preset = find_preset(cleaned)
    if preset is not None:
        if preset.engine != "kokoro":
            raise TTSError(
                f"Voice {preset.id!r} is device-only; Cloud Neural TTS only "
                "narrates Kokoro-82M presets."
            )
        return preset.voice
    if cleaned in KOKORO_MODEL_VOICES:
        return cleaned
    raise TTSError(f"Unknown voice_id: {voice_id!r}.")


def normalize_cloud_tts_speed(speed: Any) -> float:
    """Clamp playback speed into Kokoro's 0.5x–2.0x range."""
    try:
        value = float(speed)
    except (TypeError, ValueError):
        return 1.0
    if math.isnan(value) or math.isinf(value):
        return 1.0
    return max(0.5, min(2.0, value))


def _cloud_tts_headers(api_key: str | None, *, json_body: bool = False) -> dict[str, str]:
    headers: dict[str, str] = {}
    if json_body:
        headers["Content-Type"] = "application/json"
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    return headers


def _probe_cloud_tts(endpoint: CloudTtsEndpoint, headers: dict[str, str]) -> bool:
    """Bounded (~3s total) probe; /health first, then /v1/models on 404."""
    timeout = httpx.Timeout(CLOUD_TTS_PROBE_BUDGET_SECONDS)
    for url in (endpoint.health_url, endpoint.models_url):
        try:
            response = httpx.get(url, headers=headers, timeout=timeout)
        except Exception:  # noqa: BLE001 - any probe failure means unreachable
            return False
        if response.status_code < 400:
            return True
        if response.status_code != 404:
            return False
    return False


_cloud_tts_status_lock = threading.Lock()
_cloud_tts_status_cache: tuple[float, dict[str, Any]] | None = None


def _cloud_tts_voices() -> list[str]:
    return sorted(KOKORO_MODEL_VOICES)


def clear_cloud_tts_status_cache() -> None:
    """Clear the short in-memory status probe cache (used by tests/config)."""
    global _cloud_tts_status_cache
    with _cloud_tts_status_lock:
        _cloud_tts_status_cache = None


def cloud_tts_status(force: bool = False) -> dict[str, Any]:
    """Honest Cloud Neural TTS readiness report.

    Never probes when ``TTS_API_URL`` is unset. Otherwise the probe is cached
    briefly (~20s) so repeated UI status checks stay snappy and cannot hang.
    """
    settings = get_settings()
    if not settings.tts_api_url:
        return {
            "configured": False,
            "reachable": False,
            "provider": "none",
            "voices": [],
        }

    global _cloud_tts_status_cache
    now = time.monotonic()
    if not force:
        with _cloud_tts_status_lock:
            cached = _cloud_tts_status_cache
            if cached is not None and now < cached[0]:
                return dict(cached[1])

    endpoint = resolve_cloud_tts_endpoint(settings.tts_api_url)
    assert endpoint is not None  # TTS_API_URL was non-empty
    reachable = _probe_cloud_tts(
        endpoint, _cloud_tts_headers(settings.tts_api_key)
    )
    snapshot: dict[str, Any] = {
        "configured": True,
        "reachable": reachable,
        "provider": CLOUD_TTS_PROVIDER,
        "voices": _cloud_tts_voices() if reachable else [],
    }
    with _cloud_tts_status_lock:
        _cloud_tts_status_cache = (
            time.monotonic() + CLOUD_TTS_STATUS_TTL_SECONDS,
            snapshot,
        )
    return dict(snapshot)


_cloud_tts_cache_lock = threading.Lock()
_cloud_tts_cache: OrderedDict[
    tuple[str, float, str], tuple[bytes, str]
] = OrderedDict()
_cloud_tts_cache_bytes = 0


def clear_cloud_tts_cache() -> None:
    """Clear the bounded in-memory cloud audio LRU cache."""
    global _cloud_tts_cache_bytes
    with _cloud_tts_cache_lock:
        _cloud_tts_cache.clear()
        _cloud_tts_cache_bytes = 0


def _cloud_tts_cache_get(key: tuple[str, float, str]) -> tuple[bytes, str] | None:
    with _cloud_tts_cache_lock:
        value = _cloud_tts_cache.get(key)
        if value is not None:
            _cloud_tts_cache.move_to_end(key)
        return value


def _cloud_tts_cache_put(
    key: tuple[str, float, str], value: tuple[bytes, str]
) -> None:
    global _cloud_tts_cache_bytes
    audio = value[0]
    if len(audio) > CLOUD_TTS_CACHE_MAX_BYTES:
        return
    max_entries = max(1, int(CLOUD_TTS_CACHE_MAX_ENTRIES))
    max_bytes = int(CLOUD_TTS_CACHE_MAX_BYTES)
    with _cloud_tts_cache_lock:
        previous = _cloud_tts_cache.pop(key, None)
        if previous is not None:
            _cloud_tts_cache_bytes -= len(previous[0])
        _cloud_tts_cache[key] = value
        _cloud_tts_cache_bytes += len(audio)
        while _cloud_tts_cache and (
            len(_cloud_tts_cache) > max_entries
            or _cloud_tts_cache_bytes > max_bytes
        ):
            _, evicted = _cloud_tts_cache.popitem(last=False)
            _cloud_tts_cache_bytes -= len(evicted[0])


def _sniff_audio_content_type(data: bytes, response_format: str) -> str:
    if data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        return "audio/wav"
    if data.startswith(b"ID3") or data[:2] in (
        b"\xff\xfb",
        b"\xff\xf3",
        b"\xff\xf2",
        b"\xff\xfa",
    ):
        return "audio/mpeg"
    if data.startswith(b"OggS"):
        return "audio/ogg"
    if data.startswith(b"fLaC"):
        return "audio/flac"
    if data.startswith(b"FORM") and data[8:12] == b"AIFF":
        return "audio/aiff"
    return "audio/wav" if response_format == "wav" else "audio/mpeg"


def _response_header(headers: Any, name: str) -> str:
    try:
        value = headers.get(name)
    except Exception:  # noqa: BLE001 - defensive against odd header objects
        value = None
    if value is not None:
        return str(value)
    try:
        for key, item in dict(headers).items():
            if str(key).lower() == name.lower():
                return str(item)
    except Exception:  # noqa: BLE001 - non-mapping headers fall through to empty
        logger.debug("Could not read header %s from response", name)
    return ""


class _CloudFormatRejected(Exception):
    """Internal signal that upstream rejected ``response_format``."""

    def __init__(self, status_code: int, detail: str = "") -> None:
        super().__init__(detail or f"HTTP {status_code}")
        self.status_code = status_code


def _request_cloud_tts_audio(
    endpoint: CloudTtsEndpoint,
    *,
    api_key: str | None,
    response_format: str,
    text: str,
    voice: str,
    speed: float,
    timeout: httpx.Timeout,
) -> tuple[bytes, str]:
    payload = {
        "model": "kokoro",
        "input": text,
        "voice": voice,
        "response_format": response_format,
        "speed": speed,
    }
    try:
        response = httpx.post(
            endpoint.speech_url,
            headers=_cloud_tts_headers(api_key, json_body=True),
            json=payload,
            timeout=timeout,
        )
    except httpx.TimeoutException as exc:
        raise CloudTtsUnavailable(
            "Cloud Neural TTS timed out while contacting TTS_API_URL."
        ) from exc
    except httpx.HTTPError as exc:
        raise CloudTtsUnavailable(
            f"Cloud Neural TTS request failed: {exc}"
        ) from exc

    status_code = int(response.status_code)
    if status_code >= 400:
        if status_code in {400, 404, 406, 415, 422}:
            raise _CloudFormatRejected(status_code, getattr(response, "text", ""))
        raise CloudTtsUnavailable(
            f"Cloud Neural TTS upstream returned HTTP {status_code}."
        )

    audio = response.content
    if not audio:
        raise CloudTtsUnavailable("Cloud Neural TTS upstream returned empty audio.")
    if len(audio) > CLOUD_TTS_MAX_AUDIO_BYTES:
        raise CloudTtsUnavailable("Cloud Neural TTS upstream audio is too large.")

    header_type = _response_header(response.headers, "content-type")
    media_type = header_type.split(";")[0].strip().lower()
    if not media_type.startswith("audio/"):
        media_type = _sniff_audio_content_type(audio, response_format)
    return audio, media_type


def synthesize_cloud_tts(
    text: str,
    voice_id: str,
    speed: Any = 1.0,
) -> tuple[bytes, str]:
    """Proxy one sentence to ``TTS_API_URL`` and return ``(audio, mime_type)``.

    Validation runs before checking configuration so malformed requests always
    produce ``422``. Missing/asleep/failing cloud endpoints raise
    ``CloudTtsUnavailable`` (mapped to a clean prompt ``503``).
    """
    spoken = validate_text(text)
    voice = resolve_cloud_tts_voice(voice_id)
    normalized_speed = normalize_cloud_tts_speed(speed)

    settings = get_settings()
    endpoint = resolve_cloud_tts_endpoint(settings.tts_api_url)
    if endpoint is None:
        raise CloudTtsUnavailable(
            "Cloud Neural TTS is not configured on the backend. "
            f"Set {CLOUD_TTS_ENV_VAR} to an OpenAI-compatible speech server."
        )

    digest = hashlib.sha256(spoken.encode("utf-8")).hexdigest()
    cache_key = (voice, normalized_speed, digest)
    cached = _cloud_tts_cache_get(cache_key)
    if cached is not None:
        return cached

    preferred = (settings.tts_api_format or "mp3").strip().lower()
    if preferred not in {"mp3", "wav"}:
        preferred = "mp3"
    formats = [preferred]
    if preferred == "mp3":
        formats.append("wav")
    timeout = httpx.Timeout(
        settings.tts_api_timeout,
        connect=settings.tts_api_connect_timeout,
    )

    result: tuple[bytes, str] | None = None
    for index, response_format in enumerate(formats):
        try:
            result = _request_cloud_tts_audio(
                endpoint,
                api_key=settings.tts_api_key,
                response_format=response_format,
                text=spoken,
                voice=voice,
                speed=normalized_speed,
                timeout=timeout,
            )
            break
        except _CloudFormatRejected as exc:
            if index + 1 >= len(formats):
                raise CloudTtsUnavailable(
                    f"Cloud Neural TTS upstream rejected {response_format} "
                    f"format (HTTP {exc.status_code})."
                ) from exc
    if result is None:  # pragma: no cover - defensive, loop always sets or raises
        raise CloudTtsUnavailable("Cloud Neural TTS did not return audio.")

    _cloud_tts_cache_put(cache_key, result)
    return result


# ---------------------------------------------------------------------------
# Batch 17: optional server-side chapter preparation (cloud worker)
# ---------------------------------------------------------------------------
CLOUD_PREP_ENV_VAR = "CLOUD_PREP_WORKER_URL"
CLOUD_PREP_PROVIDER = "azure_kokoro"
CLOUD_PREP_TIMEOUT_SECONDS = 10.0


def cloud_prep_status() -> dict[str, Any]:
    """Honest, side-effect-free report of the chapter-prep worker.

    Reads environment configuration only — it never calls the worker — so the
    phone UI can decide between "close the app, the server prepares it" and
    the resumable local IndexedDB pre-renderer without ever hanging.
    """
    settings = get_settings()
    worker_url = settings.cloud_prep_worker_url
    if worker_url:
        return {
            "configured": True,
            "provider": CLOUD_PREP_PROVIDER,
            "message": (
                "Cloud chapter preparation is configured: queued chapters are "
                f"prepared server-side at {worker_url} and the phone may close."
            ),
        }
    return {
        "configured": False,
        "provider": "none",
        "message": (
            "Cloud prep worker not connected. Set "
            f"{CLOUD_PREP_ENV_VAR} (Azure Container Apps Kokoro-82M worker) "
            "to unlock app-closed preparation; until then chapters are "
            "prepared locally on-device (resumable, cached)."
        ),
    }


def queue_cloud_prep(
    document_id: str, from_page: int, to_page: int
) -> dict[str, Any]:
    """Queue one chapter/page-range preparation on the cloud worker.

    Raises ``CloudTtsUnavailable`` (clean 503) while the worker is unset so
    the frontend immediately offers its local fallback, and ``TTSError`` when
    a configured worker rejects the queue request.
    """
    settings = get_settings()
    worker_url = settings.cloud_prep_worker_url
    if not worker_url:
        raise CloudTtsUnavailable(
            "Cloud prep worker not connected — local preparation is available."
        )
    cleaned_id = (document_id or "").strip()
    if not cleaned_id:
        raise TTSError("A document_id is required.")
    start = max(1, int(from_page))
    end = max(start, int(to_page))
    try:
        response = httpx.post(
            f"{worker_url}/prep",
            json={
                "document_id": cleaned_id,
                "from_page": start,
                "to_page": end,
            },
            timeout=httpx.Timeout(CLOUD_PREP_TIMEOUT_SECONDS),
        )
    except Exception as exc:
        # Any network failure (DNS, TLS, timeout, refused) is "unavailable":
        # the frontend must fall back to local prep instantly, never hang.
        raise CloudTtsUnavailable(
            f"Cloud prep worker unreachable: {exc}"
        ) from exc
    if response.status_code >= 400:
        raise TTSError(
            f"Cloud prep worker rejected the queue request "
            f"(HTTP {response.status_code})."
        )
    return {
        "queued": True,
        "document_id": cleaned_id,
        "from_page": start,
        "to_page": end,
    }
