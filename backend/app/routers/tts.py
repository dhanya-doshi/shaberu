"""Voice studio endpoints: presets, zero-shot cloning, and streaming TTS."""

from __future__ import annotations

import base64
import logging
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from fastapi.responses import StreamingResponse

from app.schemas import (
    TimedSpeechResponse,
    TTSRequest,
    VoiceCloneResponse,
    VoicePresetOut,
    WordBoundaryOut,
)
from app.services import tts
from app.services.memory import MemoryError
from app.services.tts import (
    SpeechService,
    TTSError,
    VoiceCloneService,
    get_speech_service,
    get_voice_clone_service,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["voice"])

UNPROCESSABLE_CONTENT = 422

CloneServiceDep = Annotated[VoiceCloneService, Depends(get_voice_clone_service)]
SpeechServiceDep = Annotated[SpeechService, Depends(get_speech_service)]


@router.get(
    "/api/voices",
    response_model=list[VoicePresetOut],
    summary="List curated neural voices and personas grouped by accent",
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
            category=preset.category,
            rate=preset.rate,
            pitch=preset.pitch,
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
    summary="Stream MP3 speech for a text, voice, rate, and pitch",
    responses={
        200: {"content": {"audio/mpeg": {}}, "description": "Streaming MP3 audio"},
        422: {"description": "Invalid text, voice, rate, or pitch"},
    },
)
async def speak(payload: TTSRequest, service: SpeechServiceDep) -> StreamingResponse:
    try:
        plan = await service.prepare(
            payload.text,
            payload.voice_id,
            payload.rate,
            payload.pitch,
        )
    except TTSError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return StreamingResponse(
        service.stream(plan),
        media_type=tts.MP3_MEDIA_TYPE,
        headers={
            "Content-Disposition": 'inline; filename="speech.mp3"',
            "Cache-Control": "no-store",
            "X-Audio-Format": tts.AUDIO_FORMAT,
            "X-TTS-Cache": "HIT" if plan.cache_hit else "MISS",
            "X-Voice": plan.voice,
            "X-Rate": plan.rate,
            "X-Pitch": plan.pitch,
        },
    )


@router.post(
    "/api/tts/speak/timed",
    response_model=TimedSpeechResponse,
    summary="Synthesize speech and return word-boundary timing metadata",
    responses={
        200: {"description": "Base64 MP3 audio plus word timings"},
        422: {"description": "Invalid text, voice, rate, or pitch"},
    },
)
async def speak_timed(
    payload: TTSRequest,
    service: SpeechServiceDep,
) -> TimedSpeechResponse:
    try:
        result = await service.synthesize_timed(
            payload.text,
            payload.voice_id,
            payload.rate,
            payload.pitch,
        )
    except TTSError as exc:
        raise HTTPException(
            status_code=UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return TimedSpeechResponse(
        audio_base64=base64.b64encode(result.audio).decode("ascii"),
        audio_format=tts.AUDIO_FORMAT,
        voice=result.voice,
        rate=result.rate,
        pitch=result.pitch,
        cache_hit=result.cache_hit,
        duration_ms=result.duration_ms,
        word_boundaries=[
            WordBoundaryOut(
                text=boundary.text,
                offset_ms=boundary.offset_ms,
                duration_ms=boundary.duration_ms,
            )
            for boundary in result.word_boundaries
        ],
    )
