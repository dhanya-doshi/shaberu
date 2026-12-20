import { describe, expect, it } from "vitest";

import {
  pickWebSpeechLocale,
  webSpeechVoiceGender,
  type WebSpeechGender,
} from "./web-speech";

function fakeVoice(name: string, lang: string, voiceURI = name): SpeechSynthesisVoice {
  return {
    name,
    lang,
    voiceURI,
    localService: true,
    default: false,
  } as SpeechSynthesisVoice;
}

describe("webSpeechVoiceGender", () => {
  it("classifies explicit gender tokens", () => {
    expect(
      webSpeechVoiceGender(fakeVoice("Google UK English Female", "en-GB")),
    ).toBe("female");
    expect(
      webSpeechVoiceGender(fakeVoice("Google UK English Male", "en-GB")),
    ).toBe("male");
    expect(webSpeechVoiceGender(fakeVoice("en-US woman", "en-US"))).toBe(
      "female",
    );
    expect(webSpeechVoiceGender(fakeVoice("en-US man", "en-US"))).toBe("male");
    expect(
      webSpeechVoiceGender(
        fakeVoice("System Voice", "en-US", "urn:voice#female-1"),
      ),
    ).toBe("female");
  });

  it("never treats female as male just because it contains 'male'", () => {
    const femaleOnly = fakeVoice("English Female", "en-US");
    expect(webSpeechVoiceGender(femaleOnly)).toBe("female");
    expect(webSpeechVoiceGender(femaleOnly)).not.toBe("male");
    expect(
      webSpeechVoiceGender({
        name: "female voice",
        voiceURI: "female",
      } as Pick<SpeechSynthesisVoice, "name"> & { voiceURI?: string }),
    ).toBe("female");
  });

  it("returns null when there is no explicit or unambiguous marker", () => {
    expect(
      webSpeechVoiceGender(fakeVoice("Microsoft Zira Desktop", "en-US")),
    ).toBeNull();
    expect(webSpeechVoiceGender(fakeVoice("Microsoft Mark", "en-US"))).toBeNull();
    expect(webSpeechVoiceGender(fakeVoice("Samantha", "en-US"))).toBeNull();
    expect(webSpeechVoiceGender(fakeVoice("", "en-US", ""))).toBeNull();
  });

  it("returns null when both gender tokens are present", () => {
    expect(
      webSpeechVoiceGender(fakeVoice("Female Male Duo", "en-US")),
    ).toBeNull();
  });
});

describe("pickWebSpeechLocale gender matching", () => {
  it("picks the matching explicit gender for the preferred locale", () => {
    const voices = [
      fakeVoice("English (US) Female", "en-US"),
      fakeVoice("English (US) Male", "en-US"),
      fakeVoice("English (UK) Female", "en-GB"),
    ];
    expect(pickWebSpeechLocale(["en-US", "en"], voices, "male")).toMatchObject({
      lang: "en-US",
      voice: voices[1],
    });
    expect(
      pickWebSpeechLocale(["en-US", "en"], voices, "female"),
    ).toMatchObject({ lang: "en-US", voice: voices[0] });
  });

  it("prefers a same-gender exact locale over an unknown-gender voice", () => {
    const voices = [
      fakeVoice("System Default", "en-US"),
      fakeVoice("English Female", "en-US"),
    ];
    expect(
      pickWebSpeechLocale(["en-US"], voices, "female"),
    ).toMatchObject({ lang: "en-US", voice: voices[1] });
  });

  it("never knowingly selects an explicit opposite-gender voice", () => {
    const voices = [fakeVoice("English (US) Female", "en-US")];
    expect(pickWebSpeechLocale(["en-US"], voices, "male")).toEqual({
      lang: "en-US",
      voice: null,
    });
    // Sanity: the same female voice is selected for a female preset.
    expect(
      pickWebSpeechLocale(["en-US"], voices, "female"),
    ).toMatchObject({ lang: "en-US", voice: voices[0] });
  });

  it("falls back to an unmarked voice when no same-gender voice exists", () => {
    const voices = [
      fakeVoice("English (US) Female", "en-US"),
      fakeVoice("System Default", "en-US"),
    ];
    expect(
      pickWebSpeechLocale(["en-US"], voices, "male"),
    ).toMatchObject({ lang: "en-US", voice: voices[1] });
  });

  it("supports primary-language fallback with matching gender", () => {
    const voices = [
      fakeVoice("English (UK) Male", "en-GB"),
      fakeVoice("English (US) Female", "en-US"),
    ];
    expect(pickWebSpeechLocale(["en-US"], voices, "male")).toMatchObject({
      lang: "en-GB",
      voice: voices[0],
    });
  });

  it("keeps locale-only selection when no gender is requested", () => {
    const voices = [
      fakeVoice("English (UK) Male", "en-GB"),
      fakeVoice("English (US) Female", "en-US"),
    ];
    expect(pickWebSpeechLocale(["en-US", "en"], voices)).toMatchObject({
      lang: "en-US",
      voice: voices[1],
    });
    expect(pickWebSpeechLocale(["ja-JP"], voices)).toEqual({
      lang: "ja-JP",
      voice: null,
    });
  });

  it("returns the fallback locale when no device voices are exposed", () => {
    const gender: WebSpeechGender = "female";
    expect(pickWebSpeechLocale(["zh-HK", "zh"], [], gender)).toEqual({
      lang: "zh-HK",
      voice: null,
    });
  });
});
