/**
 * Pure helpers for the GPU-composited odometer readout.
 *
 * Every digit becomes its own vertical reel. Keeping the splitting logic here
 * means the component only has to position the strips and tests can prove the
 * value is never silently rounded or re-ordered.
 */

export interface OdometerFormatOptions {
  decimals?: number;
  locale?: string;
}

export function formatOdometer(
  value: number,
  options: OdometerFormatOptions = {},
): string {
  const decimals = Math.max(Math.trunc(options.decimals ?? 0) || 0, 0);
  const numeric = Number.isFinite(value) ? value : 0;
  if (!options.locale) {
    return numeric.toFixed(decimals);
  }
  return new Intl.NumberFormat(options.locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(numeric);
}

/** Split a formatted readout into individual character slots. */
export function splitOdometerText(text: string): string[] {
  return Array.from(String(text ?? ""));
}

/** Split a formatted readout into the digits that need animated reels. */
export function splitDigits(text: string): string[] {
  return splitOdometerText(text).filter((character) => character >= "0" && character <= "9");
}

/** Offset (in ``em``) for the reel strip showing one digit. */
export function digitOffset(digit: string): number {
  const value = Number(digit);
  if (!Number.isFinite(value) || value < 0 || value > 9) return 0;
  return value === 0 ? 0 : -value;
}

export function isDigit(character: string): boolean {
  return character >= "0" && character <= "9";
}
