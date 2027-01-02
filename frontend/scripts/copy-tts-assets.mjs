#!/usr/bin/env node
/**
 * Copy the local runtime assets needed by the in-browser speech workers
 * into `public/`:
 *
 * - `public/onnx/` — ONNX Runtime Web's WASM loader + binary for the Kokoro-82M
 *   worker, taken from the exact `onnxruntime-web` package instance that
 *   `@huggingface/transformers` resolves. Both files always come from the same
 *   package version and the target directory is rebuilt from scratch so two
 *   versions can never mix.
 * - `public/onnx-kitten/` — the wasm binary for the KittenTTS worker, taken
 *   from the `onnxruntime-web` instance that `@biwills/kittentts` resolves
 *   (validated against the SDK's peer pin). The worker bundles the ORT Web
 *   JS module itself; only the binary is served from here.
 * - `public/uccharan/` — the uccharan WASM core, plus the language data packs
 *   used by the catalog voices (validated against the installed package's own
 *   SHA-256 + size table before copying). The Japanese pack (`ja.ucd`) is not
 *   shipped in the npm package and is vendored in `assets/uccharan/ja.ucd`.
 *
 * Runs automatically on `postinstall`, `predev` and `prebuild`.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  copyFileSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const frontendRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const requireFromRoot = createRequire(path.join(frontendRoot, "package.json"));

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

/** Walk up from a resolved entry file until its package directory is found. */
function packageDirFromEntry(entryPath) {
  let dir = path.dirname(entryPath);
  for (;;) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not find package.json above ${entryPath}`);
    }
    dir = parent;
  }
}

function resolvePackageDir(specifier, requireFn = requireFromRoot) {
  return packageDirFromEntry(requireFn.resolve(specifier));
}

function assertFile(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`${label} is missing: ${filePath}`);
  }
  const stat = statSync(filePath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`${label} is empty or not a file: ${filePath}`);
  }
  return stat.size;
}

function assertWasmMagic(filePath, label) {
  const header = readFileSync(filePath).subarray(0, 4);
  if (!header.equals(Buffer.from([0x00, 0x61, 0x73, 0x6d]))) {
    throw new Error(`${label} is not a WebAssembly binary: ${filePath}`);
  }
}

function sha256Hex(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function recreateDir(dirPath) {
  rmSync(dirPath, { recursive: true, force: true });
  mkdirSync(dirPath, { recursive: true });
}

const publicDir = path.join(frontendRoot, "public");

/**
 * Two speech engines resolve their own `onnxruntime-web` build, and the
 * versions are allowed to differ (npm nests whichever copy a consumer pins):
 *
 * - `@huggingface/transformers` (Kokoro-82M worker) → `public/onnx/`:
 *   the `ort-wasm-simd-threaded.jsep.mjs` loader + `.wasm` pair.
 * - `@biwills/kittentts` (KittenTTS worker, exact peer pin) →
 *   `public/onnx-kitten/`: the `ort.wasm.bundle.min.mjs` API module (what the
 *   `onnxruntime-web/wasm` subpath resolves to in a browser) + the
 *   `ort-wasm-simd-threaded.wasm` binary it fetches from its own directory.
 *
 * Each copy is validated against the package the consuming engine resolves,
 * so the loader/binary pair can never mix versions.
 */
function resolveConsumerDir(consumerSpecifier) {
  return resolvePackageDir(consumerSpecifier);
}

function resolveOrtDirFrom(consumerSpecifier) {
  let consumerDir;
  try {
    consumerDir = resolveConsumerDir(consumerSpecifier);
  } catch (cause) {
    // ESM-only packages expose no require main; their exports map still
    // publishes ./package.json, which resolves to the same directory.
    if (!String(cause).includes("ERR_PACKAGE_PATH_NOT_EXPORTED")) throw cause;
    consumerDir = resolvePackageDir(`${consumerSpecifier}/package.json`);
  }
  const requireFromConsumer = createRequire(
    path.join(consumerDir, "package.json"),
  );
  return {
    consumerDir,
    ortDir: resolvePackageDir("onnxruntime-web", requireFromConsumer),
  };
}

// --- ONNX Runtime Web for the Kokoro worker (transformers-resolved) ---------
{
  const { ortDir } = resolveOrtDirFrom("@huggingface/transformers");
  const ortPackage = readJson(path.join(ortDir, "package.json"));
  const ortDistDir = path.join(ortDir, "dist");
  const ortMjsName = "ort-wasm-simd-threaded.jsep.mjs";
  const ortWasmName = "ort-wasm-simd-threaded.jsep.wasm";
  const ortMjsPath = path.join(ortDistDir, ortMjsName);
  const ortWasmPath = path.join(ortDistDir, ortWasmName);
  assertFile(ortMjsPath, "ONNX Runtime Web loader");
  assertFile(ortWasmPath, "ONNX Runtime Web WASM binary");
  assertWasmMagic(ortWasmPath, "ONNX Runtime Web WASM binary");

  // The loader and binary must be the pair that belongs to this package build.
  const ortMjsSource = readFileSync(ortMjsPath, "utf8");
  if (!ortMjsSource.includes(ortWasmName)) {
    throw new Error(
      `${ortMjsName} does not reference ${ortWasmName}; refusing to mix ONNX Runtime Web files.`,
    );
  }

  const onnxTargetDir = path.join(publicDir, "onnx");
  recreateDir(onnxTargetDir);
  copyFileSync(ortMjsPath, path.join(onnxTargetDir, ortMjsName));
  copyFileSync(ortWasmPath, path.join(onnxTargetDir, ortWasmName));
  console.log(
    `[shaberu] Kokoro ONNX assets: onnxruntime-web ${ortPackage.version} -> public/onnx (${ortMjsName}, ${ortWasmName}).`,
  );
}

// --- ONNX Runtime Web binary for the KittenTTS worker (SDK peer pin) --------
{
  const { consumerDir, ortDir } = resolveOrtDirFrom("@biwills/kittentts");
  const ortPackage = readJson(path.join(ortDir, "package.json"));
  const kittenPackage = readJson(
    path.join(consumerDir, "package.json"),
  );
  const pinnedPeer = kittenPackage.peerDependencies?.["onnxruntime-web"];
  if (pinnedPeer && ortPackage.version !== pinnedPeer) {
    throw new Error(
      `onnxruntime-web ${ortPackage.version} resolved for @biwills/kittentts does not satisfy its peer pin ${pinnedPeer}. Re-run npm install to deduplicate.`,
    );
  }

  // The KittenTTS worker bundles the ORT Web JS module itself (a static
  // `import("onnxruntime-web/wasm")` that Turbopack compiles into the worker
  // chunk); only the wasm binary is fetched at runtime, from
  // `env.wasm.wasmPaths = { wasm: "/onnx-kitten/ort-wasm-simd-threaded.wasm" }`.
  const ortDistDir = path.join(ortDir, "dist");
  const kittenWasmName = "ort-wasm-simd-threaded.wasm";
  const kittenWasmPath = path.join(ortDistDir, kittenWasmName);
  assertFile(kittenWasmPath, "KittenTTS ONNX Runtime Web WASM binary");
  assertWasmMagic(kittenWasmPath, "KittenTTS ONNX Runtime Web WASM binary");

  const kittenTargetDir = path.join(publicDir, "onnx-kitten");
  recreateDir(kittenTargetDir);
  copyFileSync(kittenWasmPath, path.join(kittenTargetDir, kittenWasmName));
  console.log(
    `[shaberu] KittenTTS ONNX assets: onnxruntime-web ${ortPackage.version} -> public/onnx-kitten (${kittenWasmName}).`,
  );
}

// --- uccharan G2P -----------------------------------------------------------
const uccharanDir = resolvePackageDir("uccharan");
const uccharanPackage = readJson(path.join(uccharanDir, "package.json"));
const { PACKS } = await import(
  pathToFileURL(path.join(uccharanDir, "packs.js")).href
);

const uccharanWasmSource = path.join(
  uccharanDir,
  "dist",
  "uccharan_wasm_bg.wasm",
);
assertFile(uccharanWasmSource, "uccharan WASM core");
assertWasmMagic(uccharanWasmSource, "uccharan WASM core");

const uccharanPacks = [
  "en-us",
  "en-gb",
  "kokoro-en-us",
  "kokoro-en-gb",
  "cmn",
  "fr",
  "hi",
  "it",
  "pt-br",
  "ja",
];

const uccharanTargetDir = path.join(publicDir, "uccharan");
const uccharanDataTargetDir = path.join(uccharanTargetDir, "data");
recreateDir(uccharanTargetDir);
mkdirSync(uccharanDataTargetDir, { recursive: true });
copyFileSync(
  uccharanWasmSource,
  path.join(uccharanTargetDir, "uccharan_wasm_bg.wasm"),
);

for (const name of uccharanPacks) {
  const expected = PACKS[name];
  if (!expected) {
    throw new Error(`uccharan packs.js has no entry for "${name}".`);
  }
  const source =
    name === "ja"
      ? path.join(frontendRoot, "assets", "uccharan", "ja.ucd")
      : path.join(uccharanDir, "data", `${name}.ucd`);
  assertFile(source, `uccharan ${name} data pack`);
  const size = statSync(source).size;
  if (size !== expected.size) {
    throw new Error(
      `uccharan ${name} pack size mismatch: got ${size}, expected ${expected.size} (package ${uccharanPackage.version}).`,
    );
  }
  const digest = sha256Hex(source);
  if (digest !== expected.sha256) {
    throw new Error(
      `uccharan ${name} pack SHA-256 mismatch: got ${digest}, expected ${expected.sha256} (package ${uccharanPackage.version}).`,
    );
  }
  copyFileSync(source, path.join(uccharanDataTargetDir, `${name}.ucd`));
}

// --- Tesseract.js v7 OCR runtime (Batch 18) --------------------------------
/**
 * Self-host the OCR worker script + WASM cores so Next.js/Vercel builds never
 * depend on a dynamic CDN import:
 *
 * - `public/tesseract/worker.min.js` — the inner Tesseract worker spawned by
 *   `tesseract.js` (passed explicitly as `workerPath`).
 * - `public/tesseract/tesseract-core-*.wasm.js` — the Emscripten glue with the
 *   WASM core INLINED (v7 `tesseract.js-core` ships no external `.wasm`
 *   references). Only the LSTM variants are needed for the default
 *   `OEM.LSTM_ONLY` engine; `getCore` picks relaxedsimd → simd → plain.
 *
 * Language traineddata stays on-demand: v7's default `langPath` is exactly
 * `https://cdn.jsdelivr.net/npm/@tesseract.js-data/<lang>/4.0.0_best_int`,
 * persistently cached in IndexedDB (idb-keyval) by tesseract.js itself —
 * compatible with `COEP: credentialless` (jsdelivr sends `ACAO: *` and the
 * fetch is credential-less).
 */
{
  const tesseractDir = resolvePackageDir("tesseract.js");
  const tesseractPackage = readJson(
    path.join(tesseractDir, "package.json"),
  );
  const coreDir = resolvePackageDir("tesseract.js-core");
  const corePackage = readJson(path.join(coreDir, "package.json"));

  const targetDir = path.join(publicDir, "tesseract");
  recreateDir(targetDir);

  const workerSource = path.join(tesseractDir, "dist", "worker.min.js");
  assertFile(workerSource, "tesseract.js worker script");
  copyFileSync(workerSource, path.join(targetDir, "worker.min.js"));

  const coreNames = [
    "tesseract-core-relaxedsimd-lstm.wasm.js",
    "tesseract-core-simd-lstm.wasm.js",
    "tesseract-core-lstm.wasm.js",
  ];
  let coreBytes = 0;
  for (const name of coreNames) {
    const source = path.join(coreDir, name);
    coreBytes += assertFile(source, `tesseract.js core ${name}`);
    copyFileSync(source, path.join(targetDir, name));
  }

  console.log(
    `[shaberu] OCR assets ready: tesseract.js ${tesseractPackage.version} + core ${corePackage.version} -> public/tesseract (worker + ${coreNames.length} cores, ${(coreBytes / 1024 / 1024).toFixed(1)} MB).`,
  );
}

console.log(
  `[shaberu] TTS assets ready: uccharan ${uccharanPackage.version} -> public/uccharan (${uccharanPacks.length} packs).`,
);
