import { describe, expect, it } from "vitest";

import {
  createKokoroProgressTracker,
  isModelWeightFile,
} from "./tts-progress";

describe("isModelWeightFile", () => {
  it("matches ONNX weight files and legacy anonymous callbacks", () => {
    expect(isModelWeightFile("onnx/model_quantized.onnx")).toBe(true);
    expect(isModelWeightFile("model.onnx")).toBe(true);
    expect(isModelWeightFile("onnx/model.onnx_data")).toBe(true);
    expect(isModelWeightFile("")).toBe(true);
    expect(isModelWeightFile(undefined)).toBe(true);
    expect(isModelWeightFile("tokenizer.json")).toBe(false);
    expect(isModelWeightFile("config.json")).toBe(false);
  });
});

describe("createKokoroProgressTracker", () => {
  it("converts Transformers.js 0..100 percentages to 0..1 fractions", () => {
    const tracker = createKokoroProgressTracker();
    expect(
      tracker.update({
        status: "progress",
        file: "onnx/model_quantized.onnx",
        progress: 45,
        loaded: 45,
        total: 100,
      }),
    ).toBeCloseTo(0.45);
    // Duplicate/backwards updates inside the same file are suppressed.
    expect(
      tracker.update({
        status: "progress",
        file: "onnx/model_quantized.onnx",
        progress: 45,
        loaded: 45,
        total: 100,
      }),
    ).toBeNull();
    expect(
      tracker.update({
        status: "progress",
        file: "onnx/model_quantized.onnx",
        progress: 46,
        loaded: 46,
        total: 100,
      }),
    ).toBeCloseTo(0.46);
  });

  it("ignores tokenizer/config progress so the UI does not peg at 100%", () => {
    const tracker = createKokoroProgressTracker();
    expect(
      tracker.update({
        status: "progress",
        file: "tokenizer.json",
        progress: 100,
        loaded: 100,
        total: 100,
      }),
    ).toBeNull();
    expect(
      tracker.update({
        status: "done",
        file: "config.json",
      }),
    ).toBeNull();
    expect(
      tracker.update({
        status: "progress",
        file: "onnx/model_quantized.onnx",
        progress: 12,
        loaded: 12,
        total: 100,
      }),
    ).toBeCloseTo(0.12);
  });

  it("emits progress when switching from one weight file to a larger sidecar", () => {
    const tracker = createKokoroProgressTracker();
    expect(
      tracker.update({
        status: "progress",
        file: "onnx/model.onnx",
        progress: 100,
        loaded: 100,
        total: 100,
      }),
    ).toBe(1);
    // A larger sidecar becomes the primary weight file.
    expect(
      tracker.update({
        status: "progress",
        file: "onnx/model.onnx_data",
        progress: 5,
        loaded: 50,
        total: 1_000,
      }),
    ).toBeCloseTo(0.05);
  });

  it("handles byte-based callbacks and completion", () => {
    const tracker = createKokoroProgressTracker();
    expect(
      tracker.update({
        status: "download",
        file: "onnx/model_quantized.onnx",
        total: 1_000,
      }),
    ).toBe(0);
    expect(
      tracker.update({
        status: "progress",
        file: "onnx/model_quantized.onnx",
        loaded: 250,
        total: 1_000,
      }),
    ).toBeCloseTo(0.25);
    expect(
      tracker.update({
        status: "done",
        file: "onnx/model_quantized.onnx",
      }),
    ).toBe(1);
    expect(tracker.update({ status: "ready" })).toBeNull();
  });

  it("accepts anonymous legacy callbacks and resets cleanly", () => {
    const tracker = createKokoroProgressTracker();
    expect(
      tracker.update({ status: "progress", progress: 30, loaded: 30, total: 100 }),
    ).toBeCloseTo(0.3);
    tracker.reset();
    expect(
      tracker.update({ status: "progress", progress: 10, loaded: 10, total: 100 }),
    ).toBeCloseTo(0.1);
  });
});
