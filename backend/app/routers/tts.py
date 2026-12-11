"""Voice studio endpoints: presets, zero-shot cloning, and streaming TTS."""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from fastapi.responses import StreamingResponse

from app.schemas import (
    TTSRequest,
    VoiceCloneResponse,
    VoicePresetOut,
)
from app.services import tts
from app.services.memory import MemoryError
from app.services.tts import TTSError, VoiceCloneService, get_voice_clone_service

logger = logging.getLogger(__name__)

router = APIRouter(tags=["voice"])

UNPROCESSABLE_CONTENT = 422

CloneServiceDep = Annotated[VoiceCloneService, Depends(get_voice_clone_service)]


@router.get(
    "/api/voices",
    response_model=list[VoicePresetOut],
    summary="List curated neural voice presets",
)
def list_voices() -> list[VoicePresetOut]:
    return [
        VoicePresetOut(
            id=preset.id,
            name=preset.name,
            language=preset.language,
            gender=preset.gender,
            voice_id=preset.voice,
            description=preset.description,
            engine=preset.engine,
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
    name: Annotated[str, Form(description="Display name, e.g. 'Jarvis'")],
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


@router.post(
    "/api/tts/speak",
    summary="Stream MP3 speech for a text and voice",
    responses={
        200: {"content": {"audio/mpeg": {}}, "description": "Streaming MP3 audio"},
        422: {"description": "Invalid text, voice, or rate"},
    },
)
async def speak(payload: TTSRequest) -> StreamingResponse:
    try:
        preset = tts.resolve_voice(payload.voice_id)
        tts.validate_text(payload.text)
        rate = tts.normalise_rate(payload.rate)
    except TTSError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return StreamingResponse(
        tts.stream_speech(payload.text, preset.id, rate),
        media_type=tts.MP3_MEDIA_TYPE,
        headers={
            "Content-Disposition": 'inline; filename="speech.mp3"',
            "Cache-Control": "no-store",
            "X-Audio-Format": tts.AUDIO_FORMAT,
        },
    )
