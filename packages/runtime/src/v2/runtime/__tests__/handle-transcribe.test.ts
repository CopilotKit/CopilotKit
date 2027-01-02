import {
  DEFAULT_MAX_AUDIO_BYTES,
  categorizeProviderError,
  handleTranscribe,
} from "../handlers/handle-transcribe";
import { createCopilotRuntimeHandler } from "../core/fetch-handler";
import type { CopilotRuntime } from "../core/runtime";
import type { TranscribeFileOptions } from "../transcription-service/transcription-service";
import { TranscriptionService } from "../transcription-service/transcription-service";
import { describe, it, expect, vi } from "vitest";

// Mock TranscriptionService
class MockTranscriptionService extends TranscriptionService {
  public lastOptions?: TranscribeFileOptions;
  public callCount = 0;

  constructor(
    private shouldThrow: boolean | Error = false,
    private returnText = "Mock transcription",
    maxAudioBytes?: number,
  ) {
    super();
    this.maxAudioBytes = maxAudioBytes;
  }

  async transcribeFile(options: TranscribeFileOptions): Promise<string> {
    this.callCount++;
    this.lastOptions = options;
    if (this.shouldThrow instanceof Error) {
      throw this.shouldThrow;
    }
    if (this.shouldThrow) {
      throw new Error("Transcription service error");
    }
    return this.returnText;
  }
}

function createBase64JsonRequest(
  audio: string,
  mimeType = "audio/webm",
  filename = "recording.webm",
): Request {
  return new Request("https://example.com/transcribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ audio, mimeType, filename }),
  });
}

describe("handleTranscribe", () => {
  const createMockRuntime = (
    transcriptionService?: TranscriptionService,
  ): CopilotRuntime => {
    return {
      agents: Promise.resolve({}),
      transcriptionService,
      beforeRequestMiddleware: undefined,
      afterRequestMiddleware: undefined,
    } as unknown as CopilotRuntime;
  };

  const createMockAudioFile = (
    name = "test.mp3",
    type = "audio/mpeg",
    size = 1024,
  ): File => {
    const content = new Uint8Array(size);
    return new File([content], name, { type });
  };

  const createFormDataRequest = (audioFile?: File): Request => {
    const formData = new FormData();
    if (audioFile) {
      formData.append("audio", audioFile);
    }

    return new Request("https://example.com/transcribe", {
      method: "POST",
      body: formData,
    });
  };

  const createJsonRequest = (): Request => {
    return new Request("https://example.com/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ test: "data" }),
    });
  };

  it("should successfully transcribe an audio file", async () => {
    const mockService = new MockTranscriptionService(false, "Hello world");
    const runtime = createMockRuntime(mockService);
    const audioFile = createMockAudioFile("test.mp3", "audio/mpeg", 2048);
    const request = createFormDataRequest(audioFile);

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body).toEqual({
      text: "Hello world",
      size: 2048,
      type: "audio/mpeg",
    });
  });

  it("should return 503 when transcription service is not configured", async () => {
    const runtime = createMockRuntime(); // No transcription service
    const audioFile = createMockAudioFile();
    const request = createFormDataRequest(audioFile);

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(503);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body).toEqual({
      error: "service_not_configured",
      message: "Transcription service is not configured",
      retryable: false,
    });
  });

  it("should return 400 when request is not form data", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);
    const request = createJsonRequest();

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(400);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body).toEqual({
      error: "invalid_request",
      message:
        "Request must include 'audio' field with base64-encoded audio data",
      retryable: false,
    });
  });

  it("should return 400 when no audio file is provided", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);
    const request = createFormDataRequest(); // No audio file

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(400);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body).toEqual({
      error: "invalid_request",
      message:
        "No audio file found in form data. Please include an 'audio' field.",
      retryable: false,
    });
  });

  it("should accept various valid audio file types", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);

    const validTypes = [
      "audio/mpeg",
      "audio/mp3",
      "audio/mp4",
      "audio/wav",
      "audio/webm",
      "audio/ogg",
      "audio/flac",
      "audio/aac",
    ];

    for (const type of validTypes) {
      const audioFile = createMockAudioFile(`test.${type.split("/")[1]}`, type);
      const request = createFormDataRequest(audioFile);

      const response = await handleTranscribe({ runtime, request });
      expect(response.status).toBe(200);
    }
  });

  it("should accept files with empty type (some browsers/systems)", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);
    const audioFile = createMockAudioFile("test.mp3", ""); // Empty type
    const request = createFormDataRequest(audioFile);

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(200);
  });

  it("should accept files with application/octet-stream type (fallback)", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);
    const audioFile = createMockAudioFile(
      "test.mp3",
      "application/octet-stream",
    );
    const request = createFormDataRequest(audioFile);

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(200);
  });

  it("should return 400 for invalid file types", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);
    const audioFile = createMockAudioFile("test.txt", "text/plain");
    const request = createFormDataRequest(audioFile);

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(400);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body.error).toBe("invalid_audio_format");
    expect(body.message).toContain("Unsupported audio format: text/plain");
    expect(body.retryable).toBe(false);
  });

  it("should return 500 when transcription service throws an error", async () => {
    const mockService = new MockTranscriptionService(true); // Will throw error
    const runtime = createMockRuntime(mockService);
    const audioFile = createMockAudioFile();
    const request = createFormDataRequest(audioFile);

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(500);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body).toEqual({
      error: "provider_error",
      message: "Transcription service error",
      retryable: true,
    });
  });

  it("should handle form data parsing errors gracefully", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);

    // Create a request with malformed form data
    const request = new Request("https://example.com/transcribe", {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=invalid" },
      body: "invalid form data",
    });

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(500);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body.error).toBe("provider_error");
    expect(body.retryable).toBe(true);
  });

  it("should handle non-File objects in form data", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);

    const formData = new FormData();
    formData.append("audio", "not a file"); // String instead of File

    const request = new Request("https://example.com/transcribe", {
      method: "POST",
      body: formData,
    });

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(400);
    expect(response.headers.get("Content-Type")).toBe("application/json");

    const body = await response.json();
    expect(body).toEqual({
      error: "invalid_request",
      message:
        "No audio file found in form data. Please include an 'audio' field.",
      retryable: false,
    });
  });

  it("should pass file metadata to transcription service", async () => {
    const mockService = new MockTranscriptionService();
    const runtime = createMockRuntime(mockService);
    const audioFile = createMockAudioFile(
      "my-recording.wav",
      "audio/wav",
      2048,
    );

    const request = createFormDataRequest(audioFile);

    const response = await handleTranscribe({ runtime, request });

    expect(response.status).toBe(200);
    expect(mockService.lastOptions).toEqual({
      audioFile: expect.objectContaining({
        name: "my-recording.wav",
        type: "audio/wav",
        size: 2048,
      }),
      mimeType: "audio/wav",
      size: 2048,
    });
  });

  describe("audio size guard", () => {
    it("rejects multipart uploads exceeding the configured maxAudioBytes without calling the service", async () => {
      const mockService = new MockTranscriptionService(false, "ok", 1024);
      const runtime = createMockRuntime(mockService);
      const oversized = createMockAudioFile("big.webm", "audio/webm", 1025);

      const response = await handleTranscribe({
        runtime,
        request: createFormDataRequest(oversized),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "audio_too_long",
        message: "Audio file is too long",
        retryable: false,
      });
      expect(mockService.callCount).toBe(0);
    });

    it("allows multipart uploads at the exact maxAudioBytes boundary", async () => {
      const mockService = new MockTranscriptionService(false, "ok", 1024);
      const runtime = createMockRuntime(mockService);
      const exact = createMockAudioFile("exact.webm", "audio/webm", 1024);

      const response = await handleTranscribe({
        runtime,
        request: createFormDataRequest(exact),
      });

      expect(response.status).toBe(200);
      expect(mockService.callCount).toBe(1);
    });

    it("rejects JSON base64 uploads exceeding maxAudioBytes before decoding or calling the service", async () => {
      const mockService = new MockTranscriptionService(false, "ok", 1024);
      const runtime = createMockRuntime(mockService);
      const base64 = Buffer.alloc(1025, 1).toString("base64");
      const atobSpy = vi.spyOn(globalThis, "atob");

      try {
        const response = await handleTranscribe({
          runtime,
          request: createBase64JsonRequest(base64),
        });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: "audio_too_long",
          message: "Audio file is too long",
          retryable: false,
        });
        expect(atobSpy).not.toHaveBeenCalled();
        expect(mockService.callCount).toBe(0);
      } finally {
        atobSpy.mockRestore();
      }
    });

    it("handles data URL prefixes and whitespace when checking JSON base64 size", async () => {
      const mockService = new MockTranscriptionService(false, "ok", 12);
      const runtime = createMockRuntime(mockService);

      // 12 bytes with embedded whitespace stays within limit
      const exactRaw = Buffer.alloc(12, 1).toString("base64");
      const exactWithWhitespace = `data:audio/webm;base64,${exactRaw.slice(0, 8)}\n${exactRaw.slice(8)}`;
      const okResponse = await handleTranscribe({
        runtime,
        request: createBase64JsonRequest(exactWithWhitespace),
      });
      expect(okResponse.status).toBe(200);
      expect(mockService.callCount).toBe(1);

      // 13 bytes exceeds limit and does not invoke the service
      const overRaw = Buffer.alloc(13, 1).toString("base64");
      const overWithPrefix = `data:audio/webm;base64,${overRaw}`;
      const errResponse = await handleTranscribe({
        runtime,
        request: createBase64JsonRequest(overWithPrefix),
      });
      expect(errResponse.status).toBe(400);
      expect((await errResponse.json()).error).toBe("audio_too_long");
      expect(mockService.callCount).toBe(1);
    });

    it("enforces the default 25 MB limit on single-route transcribe requests without calling the provider", async () => {
      const mockService = new MockTranscriptionService(false, "ok");
      const runtime = createMockRuntime(mockService);
      const handler = createCopilotRuntimeHandler({
        runtime,
        basePath: "/api/copilotkit",
        mode: "single-route",
      });

      const bigBase64 = Buffer.alloc(DEFAULT_MAX_AUDIO_BYTES + 1, 1).toString(
        "base64",
      );
      const request = new Request("https://example.com/api/copilotkit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "transcribe",
          body: {
            audio: bigBase64,
            mimeType: "audio/webm",
            filename: "big.webm",
          },
        }),
      });

      const response = await handler(request);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "audio_too_long",
        message: "Audio file is too long",
        retryable: false,
      });
      expect(mockService.callCount).toBe(0);
    });
  });

  describe("provider error classification", () => {
    it("classifies plain Error size rejections as 400 audio_too_long", async () => {
      const mockService = new MockTranscriptionService(
        new Error(
          "Request too large for whisper-1: 26214400 bytes (max 25 MB)",
        ),
      );
      const runtime = createMockRuntime(mockService);

      const response = await handleTranscribe({
        runtime,
        request: createFormDataRequest(createMockAudioFile()),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "audio_too_long",
        message: "Audio file is too long",
        retryable: false,
      });
    });

    it("classifies SDK status errors accurately", async () => {
      const cases = [
        {
          error: Object.assign(new Error("Too many requests"), { status: 429 }),
          expectedStatus: 429,
          expectedCode: "rate_limited",
          expectedRetryable: true,
        },
        {
          error: Object.assign(new Error("Invalid credentials"), {
            status: 401,
          }),
          expectedStatus: 401,
          expectedCode: "auth_failed",
          expectedRetryable: false,
        },
        {
          error: Object.assign(new Error("Forbidden"), { status: 403 }),
          expectedStatus: 401,
          expectedCode: "auth_failed",
          expectedRetryable: false,
        },
        {
          error: Object.assign(
            new Error("Maximum content size limit (26214400) exceeded"),
            { status: 413 },
          ),
          expectedStatus: 400,
          expectedCode: "audio_too_long",
          expectedRetryable: false,
        },
        {
          error: Object.assign(new Error("Unsupported media type"), {
            status: 415,
          }),
          expectedStatus: 400,
          expectedCode: "invalid_audio_format",
          expectedRetryable: false,
        },
        {
          error: Object.assign(
            new Error(
              "Invalid file format. Supported formats: ['flac', 'mp3']",
            ),
            { status: 400 },
          ),
          expectedStatus: 400,
          expectedCode: "invalid_audio_format",
          expectedRetryable: false,
        },
        {
          error: Object.assign(
            new Error(
              "Audio file is too short. Minimum audio length is 0.1 seconds.",
            ),
            { status: 400, code: "audio_too_short" },
          ),
          expectedStatus: 400,
          expectedCode: "audio_too_short",
          expectedRetryable: false,
        },
        {
          error: Object.assign(new Error("File exceeds 25 MB limit"), {
            statusCode: 400,
          }),
          expectedStatus: 400,
          expectedCode: "audio_too_long",
          expectedRetryable: false,
        },
        {
          error: Object.assign(new Error("API key not valid"), {
            status: 400,
          }),
          expectedStatus: 401,
          expectedCode: "auth_failed",
          expectedRetryable: false,
        },
        {
          error: Object.assign(new Error("Unrecognized parameter: foo"), {
            status: 400,
          }),
          expectedStatus: 400,
          expectedCode: "invalid_request",
          expectedRetryable: false,
        },
        {
          error: Object.assign(new Error("Upstream failure"), {
            response: { status: 503 },
          }),
          expectedStatus: 500,
          expectedCode: "provider_error",
          expectedRetryable: true,
        },
        {
          // Explicit 5xx should remain provider_error even if message mentions "rate"
          error: Object.assign(
            new Error("Internal error computing sample rate"),
            { status: 500 },
          ),
          expectedStatus: 500,
          expectedCode: "provider_error",
          expectedRetryable: true,
        },
      ];

      for (const testCase of cases) {
        const mockService = new MockTranscriptionService(testCase.error);
        const runtime = createMockRuntime(mockService);

        const response = await handleTranscribe({
          runtime,
          request: createFormDataRequest(createMockAudioFile()),
        });

        expect(response.status).toBe(testCase.expectedStatus);
        const body = await response.json();
        expect(body.error).toBe(testCase.expectedCode);
        expect(body.retryable).toBe(testCase.expectedRetryable);
      }
    });

    it("avoids substring false positives for plain Error messages", () => {
      // "generate" contains "rate" -> must not be classified as rate_limited
      expect(
        categorizeProviderError(new Error("Failed to generate transcription")),
      ).toEqual({
        error: "provider_error",
        message: "Failed to generate transcription",
        retryable: true,
      });

      // "authority" contains "auth" -> must not be classified as auth_failed
      expect(
        categorizeProviderError(
          new Error("unable to verify certificate authority"),
        ),
      ).toEqual({
        error: "provider_error",
        message: "unable to verify certificate authority",
        retryable: true,
      });

      // "sample rate" contains "rate" -> invalid_audio_format, not rate_limited
      expect(
        categorizeProviderError(new Error("Unsupported sample rate")),
      ).toEqual({
        error: "invalid_audio_format",
        message: "Unsupported sample rate",
        retryable: false,
      });

      // Byte count containing "401" must not be classified as auth_failed
      expect(
        categorizeProviderError(
          new Error(
            "Request too large for whisper-1: 26214401 bytes (max 25 MB)",
          ),
        ),
      ).toEqual({
        error: "audio_too_long",
        message: "Audio file is too long",
        retryable: false,
      });

      // JS runtime TypeError mentioning 'length' must remain provider_error
      expect(
        categorizeProviderError(
          new TypeError(
            "Cannot read properties of undefined (reading 'length')",
          ),
        ),
      ).toEqual({
        error: "provider_error",
        message: "Cannot read properties of undefined (reading 'length')",
        retryable: true,
      });
    });

    it("classifies plain Error fallback cases for format, rate limit, auth, and short audio", () => {
      expect(
        categorizeProviderError(
          new Error("Invalid file format. Supported formats: ['mp3', 'wav']"),
        ),
      ).toEqual({
        error: "invalid_audio_format",
        message: "Invalid file format. Supported formats: ['mp3', 'wav']",
        retryable: false,
      });

      expect(
        categorizeProviderError(new Error("Rate limit exceeded for whisper-1")),
      ).toEqual({
        error: "rate_limited",
        message: "Rate limited. Please try again later.",
        retryable: true,
      });

      expect(
        categorizeProviderError(new Error("Request rate exceeded")),
      ).toEqual({
        error: "rate_limited",
        message: "Rate limited. Please try again later.",
        retryable: true,
      });

      expect(
        categorizeProviderError(
          Object.assign(new Error("Something went wrong"), {
            name: "RateLimitError",
          }),
        ),
      ).toEqual({
        error: "rate_limited",
        message: "Rate limited. Please try again later.",
        retryable: true,
      });

      expect(
        categorizeProviderError(new Error("401 Incorrect API key provided")),
      ).toEqual({
        error: "auth_failed",
        message: "Authentication failed with transcription provider",
        retryable: false,
      });

      expect(categorizeProviderError(new Error("Not authorized"))).toEqual({
        error: "auth_failed",
        message: "Authentication failed with transcription provider",
        retryable: false,
      });

      expect(categorizeProviderError(new Error("OAuth token expired"))).toEqual(
        {
          error: "auth_failed",
          message: "Authentication failed with transcription provider",
          retryable: false,
        },
      );

      expect(
        categorizeProviderError(
          Object.assign(new Error("Something went wrong"), {
            name: "AuthenticationError",
          }),
        ),
      ).toEqual({
        error: "auth_failed",
        message: "Authentication failed with transcription provider",
        retryable: false,
      });

      expect(
        categorizeProviderError(
          new Error(
            "Audio file is too short. Minimum audio length is 0.1 seconds.",
          ),
        ),
      ).toEqual({
        error: "audio_too_short",
        message: "Audio is too short to transcribe",
        retryable: false,
      });
    });
  });
});
