"""Voice endpoints: the copyright-clean catalog and zero-shot cloning.

Neural synthesis itself runs client-side in the browser on the Apache-2.0
Kokoro-82M v1.0 model (with the native Web Speech API for locales Kokoro does
not ship, as an explicit opt-in, and as a visibly reported last-resort
fallback), so this router only serves the curated voice catalog and the
optional cloning Space. See ``docs/THIRD_PARTY_NOTICES.md`` for model
attribution.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status

from app.schemas import VoiceCloneResponse, VoicePresetOut
from app.services.memory import MemoryError
from app.services.tts import (
    TTSError,
    VoiceCloneService,
    get_voice_clone_service,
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
