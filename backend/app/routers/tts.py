"""Voice endpoints: the copyright-clean catalog, zero-shot cloning and TTS proxy.

Neural narration uses the Apache-2.0 Kokoro-82M model. On desktop the model
can still run client-side in the browser as an explicit opt-in, while the
optional Cloud Neural proxy (``POST /api/tts`` -> ``TTS_API_URL``) streams
small audio clips to phones/desktops with no WASM download. The native Web
Speech API remains the instant fallback for locales Kokoro does not ship,
explicit opt-in, or when the cloud endpoint is unconfigured/sleeping. See
``docs/THIRD_PARTY_NOTICES.md`` for model attribution.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Response,
    UploadFile,
    status,
)

from app.schemas import (
    ClonedVoiceOut,
    CloudPrepRequest,
    CloudPrepStatus,
    CloudTtsRequest,
    CloudTtsStatus,
    VoiceCloneDeleteResponse,
    VoiceCloneResponse,
    VoiceCloneStatus,
    VoicePresetOut,
)
from app.services.memory import MemoryError
from app.services.tts import (
    CLOUD_TTS_AUDIO_CACHE_CONTROL,
    CLOUD_TTS_STATUS_CACHE_CONTROL,
    CloudTtsUnavailable,
    TTSError,
    VoiceCloneService,
    clone_status,
    cloud_prep_status,
    cloud_tts_status,
    get_voice_clone_service,
    queue_cloud_prep,
    synthesize_cloud_tts,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["voice"])

UNPROCESSABLE_CONTENT = 422

CloneServiceDep = Annotated[VoiceCloneService, Depends(get_voice_clone_service)]


@router.get(
    "/api/voices",
    response_model=list[VoicePresetOut],
    summary="List the curated Shaberu voice catalog grouped by language",
)
def list_voices() -> list[VoicePresetOut]:
    from app.services import tts

    return [
        VoicePresetOut(
            id=preset.id,
            name=preset.name,
            language=preset.language,
            gender=preset.gender,
            voice_id=preset.voice,
            description=preset.description,
            engine=preset.engine,
            category=preset.category,
            style=preset.style,
            license=preset.license,
            kokoro_support=preset.kokoro_support,
            web_speech_locales=list(preset.web_speech_locales),
        )
        for preset in tts.list_presets()
    ]


@router.post(
    "/api/voices/clone",
    response_model=VoiceCloneResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Register a zero-shot character voice from a 10-30s clip",
)
async def clone_voice(
    name: Annotated[str, Form(description="Display name, e.g. 'Sage'")],
    file: Annotated[UploadFile, File(description="WAV/MP3 reference clip, 10-30 seconds")],
    service: CloneServiceDep,
    language: Annotated[str, Form(description="Language code")] = "en",
    text: Annotated[str | None, Form(description="Preview text to synthesize")] = None,
) -> VoiceCloneResponse:
    filename = file.filename or "reference.wav"
    audio = await file.read()

    try:
        profile = service.create_voice(
            name=name,
            audio=audio,
            filename=filename,
            language=language,
            preview_text=text,
        )
    except TTSError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc
    except MemoryError as exc:
        logger.warning("Voice cloning storage failed: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The voice storage service is unavailable.",
        ) from exc

    return VoiceCloneResponse(**profile)


@router.get(
    "/api/voices/clone/status",
    response_model=VoiceCloneStatus,
    summary="Report whether the zero-shot cloning Space is configured",
)
def get_clone_status() -> VoiceCloneStatus:
    """Honest, side-effect-free cloning readiness report.

    Never calls the Space (so it cannot hang a free-tier container); it only
    reads env configuration. ``configured`` is false until ``HF_VOICE_SPACE``
    is set, and ``message`` names the exact env vars so the UI can disable the
    Create button and explain why instead of faking success.
    """
    return VoiceCloneStatus(**clone_status())


@router.get(
    "/api/voices/clone",
    response_model=list[ClonedVoiceOut],
    summary="List stored cloned voices",
)
def list_cloned_voices(service: CloneServiceDep) -> list[ClonedVoiceOut]:
    try:
        rows = service.list_cloned_voices()
    except TTSError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    return [ClonedVoiceOut(**row) for row in rows]


@router.delete(
    "/api/voices/clone/{voice_id}",
    response_model=VoiceCloneDeleteResponse,
    summary="Delete a cloned voice",
)
def delete_cloned_voice(
    voice_id: str, service: CloneServiceDep
) -> VoiceCloneDeleteResponse:
    try:
        service.delete_cloned_voice(voice_id)
    except TTSError as exc:
        # A missing id is a 404; any other storage problem is a 503.
        code = (
            status.HTTP_404_NOT_FOUND
            if "does not exist" in str(exc)
            else status.HTTP_503_SERVICE_UNAVAILABLE
        )
        raise HTTPException(status_code=code, detail=str(exc)) from exc
    return VoiceCloneDeleteResponse(deleted=True, id=voice_id)


@router.get(
    "/api/tts/status",
    response_model=CloudTtsStatus,
    summary="Report whether Cloud Neural TTS is configured and reachable",
)
def get_tts_status(response: Response) -> CloudTtsStatus:
    """Bounded honest report used by the frontend engine picker.

    Never probes when ``TTS_API_URL`` is unset; otherwise the probe is capped
    at ~3s and cached briefly so mobile first-play never waits on a sleeping
    Space before falling back to instant browser TTS.
    """
    response.headers["Cache-Control"] = CLOUD_TTS_STATUS_CACHE_CONTROL
    return CloudTtsStatus(**cloud_tts_status())


@router.post(
    "/api/tts",
    summary="Proxy one sentence to the configured Cloud Neural TTS endpoint",
    responses={
        200: {"content": {"audio/mpeg": {}, "audio/wav": {}}},
        422: {"description": "Invalid text, voice_id or speed"},
        503: {"description": "Cloud Neural TTS unconfigured, asleep or unreachable"},
    },
)
def synthesize_tts(payload: CloudTtsRequest) -> Response:
    """Validate then proxy sentence audio; clean 503 keeps mobile fallback instant."""
    try:
        audio, media_type = synthesize_cloud_tts(
            payload.text, payload.voice_id, payload.speed
        )
    except CloudTtsUnavailable as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except TTSError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc
    return Response(
        content=audio,
        media_type=media_type,
        headers={"Cache-Control": CLOUD_TTS_AUDIO_CACHE_CONTROL},
    )


@router.get(
    "/api/tts/cloud-prep/status",
    response_model=CloudPrepStatus,
    summary="Report whether server-side chapter prep (cloud worker) is configured",
)
def get_cloud_prep_readiness() -> CloudPrepStatus:
    """Batch 17: honest, side-effect-free chapter-prep readiness report.

    Never calls the worker (so it cannot hang a phone on a sleeping
    container); it only reads ``CLOUD_PREP_WORKER_URL``. Until the Azure
    worker activates, ``configured`` stays false and the frontend runs its
    resumable local IndexedDB pre-renderer with honest copy.
    """
    return CloudPrepStatus(**cloud_prep_status())


@router.post(
    "/api/tts/cloud-prep",
    summary="Queue one chapter/page-range preparation on the cloud worker",
    responses={
        200: {"description": "Chapter queued on the cloud worker"},
        422: {"description": "Invalid payload"},
        503: {
            "description": "Cloud prep worker not connected / unreachable"
        },
    },
)
def post_cloud_prep(payload: CloudPrepRequest) -> dict[str, object]:
    """Queue server-side prep; a clean 503 keeps the local fallback instant."""
    try:
        return queue_cloud_prep(
            payload.document_id, payload.from_page, payload.to_page
        )
    except CloudTtsUnavailable as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
    except TTSError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc
