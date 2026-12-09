import type { TranscribeFileOptions } from "@copilotkit/runtime/v2";
import { describe, expect, it } from "vitest";

import { TranscriptionServiceOpenAI } from "../transcription/transcription-service-openai.js";

interface TranscriptionRequest {
  model?: string;
  language?: string;
  languages?: string[];
  prompt?: string;
  temperature?: number;
}

/**
 * Minimal stand-in for the OpenAI client: records what the service sends and
 * answers with the shape `transcribeFile` reads (`response.text`).
 */
function clientRecording(into: TranscriptionRequest[]) {
  return {
    audio: {
      transcriptions: {
        create: async (request: TranscriptionRequest) => {
          into.push(request);
          return { text: "transcribed" };
        },
      },
    },
  } as unknown as ConstructorParameters<
    typeof TranscriptionServiceOpenAI
  >[0]["openai"];
}

const audioFile: TranscribeFileOptions = {
  audioFile: new File([], "clip.mp3"),
};

describe("TranscriptionServiceOpenAI", () => {
  it("uses a model OpenAI still serves instead of the retiring whisper-1", async () => {
    const requests: TranscriptionRequest[] = [];
    const service = new TranscriptionServiceOpenAI({
      openai: clientRecording(requests),
    });

    await service.transcribeFile(audioFile);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.model).toBe("gpt-transcribe");
  });

  it("still honours a model the caller sets explicitly", async () => {
    const requests: TranscriptionRequest[] = [];
    const service = new TranscriptionServiceOpenAI({
      openai: clientRecording(requests),
      model: "whisper-1",
    });

    await service.transcribeFile(audioFile);

    expect(requests[0]?.model).toBe("whisper-1");
  });

  it("sends the language hint as `languages` to gpt-transcribe, never both fields", async () => {
    const requests: TranscriptionRequest[] = [];
    const service = new TranscriptionServiceOpenAI({
      openai: clientRecording(requests),
      language: "en",
    });

    await service.transcribeFile(audioFile);

    expect(requests[0]?.languages).toEqual(["en"]);
    expect(requests[0]).not.toHaveProperty("language");
  });

  it("keeps the singular `language` field for a model that reads it", async () => {
    const requests: TranscriptionRequest[] = [];
    const service = new TranscriptionServiceOpenAI({
      openai: clientRecording(requests),
      model: "whisper-1",
      language: "de",
    });

    await service.transcribeFile(audioFile);

    expect(requests[0]?.language).toBe("de");
    expect(requests[0]).not.toHaveProperty("languages");
  });

  it("forwards prompt and temperature when they are set", async () => {
    const requests: TranscriptionRequest[] = [];
    const service = new TranscriptionServiceOpenAI({
      openai: clientRecording(requests),
      prompt: "domain terms",
      temperature: 0,
    });

    await service.transcribeFile(audioFile);

    expect(requests[0]).toMatchObject({
      prompt: "domain terms",
      temperature: 0,
    });
  });
});
