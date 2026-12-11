export function splitSentences(text: string): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  // Latin, CJK (。！？), and Devanagari danda (।) terminators.
  const matches = normalized.match(/[^.!?…。！？।]+[.!?…。！？।]*/g);
  return (matches ?? []).map((sentence) => sentence.trim()).filter(Boolean);
}

export type Paragraph = {
  sentences: string[];
};

export function buildParagraphs(text: string): Paragraph[] {
  return text
    .split(/\n{2,}/)
    .map((paragraph) => splitSentences(paragraph))
    .filter((sentences) => sentences.length > 0)
    .map((sentences) => ({ sentences }));
}

export function flattenParagraphs(paragraphs: Paragraph[]): string[] {
  return paragraphs.flatMap((paragraph) => paragraph.sentences);
}

export function estimateMinutes(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 180));
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  return `${minutes}:${remainder.toString().padStart(2, "0")}`;
}
