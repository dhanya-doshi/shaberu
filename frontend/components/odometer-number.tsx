"use client";

import { digitOffset, formatOdometer, isDigit, splitOdometerText } from "@/lib/odometer";

interface OdometerNumberProps {
  value: number;
  decimals?: number;
  suffix?: string;
  prefix?: string;
  className?: string;
  locale?: string;
}

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

/**
 * Animated numeric readout. Digits slide on their own vertical strips with
 * ``transform: translateY`` only, so the browser can composite them without
 * layout and the width never jitters (``tabular-nums``).
 */
export function OdometerNumber({
  value,
  decimals = 0,
  suffix = "",
  prefix = "",
  className = "",
  locale,
}: OdometerNumberProps) {
  const text = formatOdometer(value, { decimals, locale });
  const characters = splitOdometerText(text);
  let reelIndex = 0;

  return (
    <span
      className={`odometer-number ${className}`.trim()}
      aria-label={`${prefix}${text}${suffix}`}
    >
      {prefix && <span aria-hidden="true">{prefix}</span>}
      <span aria-hidden="true" className="odometer-track">
        {characters.map((character, index) => {
          if (!isDigit(character)) {
            return (
              <span key={`static-${index}`} className="odometer-static">
                {character}
              </span>
            );
          }
          const digit = Number(character);
          const currentReel = reelIndex++;
          return (
            <span key={`reel-${currentReel}`} className="odometer-reel">
              <span
                className="odometer-strip"
                style={{ transform: `translateY(${digitOffset(character)}em)` }}
              >
                {DIGITS.map((item) => (
                  <span key={`${item}-${currentReel}`} className="odometer-digit">
                    {item}
                  </span>
                ))}
              </span>
              {/* Keep the semantic digit available to assistive tech. */}
              <span className="sr-only">{DIGITS[digit]}</span>
            </span>
          );
        })}
      </span>
      {suffix && <span aria-hidden="true">{suffix}</span>}
    </span>
  );
}
