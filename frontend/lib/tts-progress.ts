/**
 * Progress aggregation for Transformers.js model downloads.
 *
 * Transformers.js invokes `progress_callback` separately for every model
 * file (config, tokenizer, `.onnx` weights) and reports `progress` as a 0..100
 * percentage. Displaying that value naively makes the UI jump to 100% on the
 * first tiny config/tokenizer file and then appear stuck. This tracker keeps
 * only the `.onnx` weight download(s) as the source of truth and emits
 * monotonic progress for the active weight file.
 */

export interface TransformersProgressInfo {
  status?: string;
  name?: string;
  file?: string;
  /** Transformers.js reports `progress` as a percentage (0..100). */
  progress?: number;
  loaded?: number;
  total?: number;
}

export interface KokoroProgressTracker {
  /** Returns a 0..1 fraction when it should be shown, else null. */
  update(info: TransformersProgressInfo): number | null;
  reset(): void;
}

interface FileProgress {
  key: string;
  fraction: number;
  loaded: number;
  total: number;
  seq: number;
}

function clampFraction(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/**
 * True for model weight files (`model_quantized.onnx`, `model.onnx`,
 * `model.onnx_data`, …) and for legacy callbacks that omit the file name.
 */
export function isModelWeightFile(file: string | undefined): boolean {
  const normalized = (file ?? "").trim().toLowerCase();
  return normalized.length === 0 || normalized.includes(".onnx");
}

export function createKokoroProgressTracker(): KokoroProgressTracker {
  let files = new Map<string, FileProgress>();
  let lastKey: string | null = null;
  let lastFraction = -1;
  let seq = 0;

  const reset = () => {
    files = new Map();
    lastKey = null;
    lastFraction = -1;
    seq = 0;
  };

  const primaryFile = (): FileProgress | null => {
    // Usually one weight file exists. When an ONNX model has a sidecar data
    // file, the largest file is the bulk of the download.
    let best: FileProgress | null = null;
    for (const entry of files.values()) {
      if (best === null) {
        best = entry;
        continue;
      }
      if (entry.total !== best.total) {
        if (entry.total > best.total) best = entry;
      } else if (entry.seq > best.seq) {
        best = entry;
      }
    }
    return best;
  };

  const update = (info: TransformersProgressInfo): number | null => {
    const status = info.status ?? "progress";
    if (status === "ready") return null;
    const file = (info.file ?? "").trim();
    // Tiny tokenizer/config files do not drive the model-download percentage.
    if (!isModelWeightFile(file)) return null;

    const key = file || "model";
    const existing = files.get(key);
    const total =
      typeof info.total === "number" && Number.isFinite(info.total) && info.total > 0
        ? info.total
        : (existing?.total ?? 0);

    let fraction: number | null = null;
    if (status === "done") {
      fraction = 1;
    } else if (status === "initiate" || status === "download") {
      fraction = existing?.fraction ?? 0;
    } else if (typeof info.progress === "number" && Number.isFinite(info.progress)) {
      fraction = clampFraction(info.progress / 100);
    } else if (
      total > 0 &&
      typeof info.loaded === "number" &&
      Number.isFinite(info.loaded)
    ) {
      fraction = clampFraction(info.loaded / total);
    }
    if (fraction === null) return null;

    const loaded =
      status === "done"
        ? total || existing?.loaded || 0
        : typeof info.loaded === "number" && Number.isFinite(info.loaded)
          ? Math.max(info.loaded, 0)
          : fraction * total;

    files.set(key, {
      key,
      fraction,
      loaded,
      total,
      seq: ++seq,
    });

    const primary = primaryFile();
    if (!primary) return null;
    if (primary.key === lastKey) {
      if (primary.fraction <= lastFraction) return null;
      lastFraction = primary.fraction;
      return primary.fraction;
    }
    lastKey = primary.key;
    lastFraction = primary.fraction;
    return primary.fraction;
  };

  return { update, reset };
}
