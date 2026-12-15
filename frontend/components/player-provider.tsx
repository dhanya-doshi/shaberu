"use client";

// Compatibility entry point: playback now lives in a root-level provider that
// also owns the mini-player state (document, page, sentence, speed, voice).
export * from "@/components/playback-provider";
