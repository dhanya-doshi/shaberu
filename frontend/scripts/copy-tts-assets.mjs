#!/usr/bin/env node
/**
 * Copy the local runtime assets needed by the in-browser Kokoro-82M worker
 * into `public/`:
 *
 * - `public/onnx/` — ONNX Runtime Web's WASM loader + binary, taken from the
 *   exact `onnxruntime-web` package instance that `@huggingface/transformers`
 *   resolves. Both files always come from the same package version and the
 *   target directory is rebuilt from scratch so two versions can never mix.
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
  realpathSync,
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

// --- ONNX Runtime Web -------------------------------------------------------
const ortDir = resolvePackageDir("onnxruntime-web");
const transformersDir = resolvePackageDir("@huggingface/transformers");
const requireFromTransformers = createRequire(
  path.join(transformersDir, "package.json"),
);
const transformersOrtDir = resolvePackageDir(
  "onnxruntime-web",
  requireFromTransformers,
);
const realOrtDir = realpathSync(ortDir);
const realTransformersOrtDir = realpathSync(transformersOrtDir);
if (realOrtDir !== realTransformersOrtDir) {
  throw new Error(
    `Mixed onnxruntime-web installs detected: transformers resolves ${transformersOrtDir}, expected ${ortDir}. Deduplicate onnxruntime-web before building.`,
  );
}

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

const publicDir = path.join(frontendRoot, "public");
const onnxTargetDir = path.join(publicDir, "onnx");
recreateDir(onnxTargetDir);
copyFileSync(ortMjsPath, path.join(onnxTargetDir, ortMjsName));
copyFileSync(ortWasmPath, path.join(onnxTargetDir, ortWasmName));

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

console.log(
  `[shaberu] TTS assets ready: onnxruntime-web ${ortPackage.version} -> public/onnx (${ortMjsName}, ${ortWasmName}); uccharan ${uccharanPackage.version} -> public/uccharan (${uccharanPacks.length} packs).`,
);
