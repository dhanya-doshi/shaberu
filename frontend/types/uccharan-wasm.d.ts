declare module "uccharan-wasm" {
  export type UccharanInitInput =
    | Uint8Array
    | ArrayBuffer
    | { module_or_path: Uint8Array | ArrayBuffer | Response | Request | URL | string };

  export default function initWasm(
    input?: UccharanInitInput,
  ): Promise<unknown>;

  export function has(langTag: string): boolean;
  export function hasMisaki(langTag: string): boolean;
  export function load(langTag: string, bytes: Uint8Array | number[]): void;
  export function loadKokoro(bytes: Uint8Array | number[]): string;
  export function render(
    text: string,
    langTag: string,
    profileName: string,
    normalize: string,
    improved: boolean,
    hinglish: boolean,
    punctuation: boolean,
    flags: boolean,
  ): string;
  export function kokoroIds(tokens: string): Int32Array;
  export function version(): string;
}
