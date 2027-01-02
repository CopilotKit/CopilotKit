import type { CopilotRuntimeLike } from "../core/runtime";
import {
  TranscriptionErrorCode,
  TranscriptionErrors,
} from "@copilotkit/shared";
import type { TranscriptionErrorResponse } from "@copilotkit/shared";

/**
 * Default maximum allowed audio payload size in bytes (25 MB),
 * matching the limit enforced by standard transcription models.
 */
export const DEFAULT_MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/**
 * HTTP status codes for transcription error codes
 */
const ERROR_STATUS_CODES: Record<TranscriptionErrorCode, number> = {
  [TranscriptionErrorCode.SERVICE_NOT_CONFIGURED]: 503,
  [TranscriptionErrorCode.INVALID_AUDIO_FORMAT]: 400,
  [TranscriptionErrorCode.AUDIO_TOO_LONG]: 400,
  [TranscriptionErrorCode.AUDIO_TOO_SHORT]: 400,
  [TranscriptionErrorCode.RATE_LIMITED]: 429,
  [TranscriptionErrorCode.AUTH_FAILED]: 401,
  [TranscriptionErrorCode.PROVIDER_ERROR]: 500,
  [TranscriptionErrorCode.NETWORK_ERROR]: 502,
  [TranscriptionErrorCode.INVALID_REQUEST]: 400,
};

interface HandleTranscribeParameters {
  runtime: CopilotRuntimeLike;
  request: Request;
}

interface Base64AudioInput {
  audio: string; // base64-encoded audio data
  mimeType: string;
  filename?: string;
}

const VALID_AUDIO_TYPES = [
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/wav",
  "audio/webm",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
];

function isValidAudioType(type: string): boolean {
  // Extract base MIME type (before semicolon) to handle types like "audio/webm; codecs=opus"
  const baseType = type.split(";")[0]?.trim() ?? "";
  return (
    VALID_AUDIO_TYPES.includes(baseType) ||
    baseType === "" ||
    baseType === "application/octet-stream"
  );
}

function createErrorResponse(
  errorResponse: TranscriptionErrorResponse,
): Response {
  const status = ERROR_STATUS_CODES[errorResponse.error] ?? 500;
  return new Response(JSON.stringify(errorResponse), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function resolveMaxAudioBytes(
  transcriptionService: CopilotRuntimeLike["transcriptionService"],
): number {
  const configured = transcriptionService?.maxAudioBytes;
  if (typeof configured === "number" && configured > 0) {
    return configured;
  }
  return DEFAULT_MAX_AUDIO_BYTES;
}

function stripBase64DataUrlPrefix(base64: string): string {
  // Remove data URL prefix if present (e.g., "data:audio/webm;base64,")
  const commaIndex = base64.indexOf(",");
  return commaIndex === -1 ? base64 : base64.slice(commaIndex + 1);
}

function exceedsMaxBase64Bytes(
  base64Data: string,
  maxAudioBytes: number,
): boolean {
  // Fast O(1) upper bound: decoded bytes can never exceed floor(length * 3 / 4).
  if (Math.floor((base64Data.length * 3) / 4) <= maxAudioBytes) {
    return false;
  }

  let nonWhitespace = 0;
  let trailingEquals = 0;
  for (let i = 0; i < base64Data.length; i++) {
    const code = base64Data.charCodeAt(i);
    // WHATWG atob ignores ASCII whitespace (\t, \n, \f, \r, space).
    if (
      code === 32 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    ) {
      continue;
    }
    nonWhitespace++;
    if (code === 61 /* '=' */) {
      trailingEquals++;
    } else {
      trailingEquals = 0;
    }
    // Even with maximum padding (2 bytes), this already exceeds maxAudioBytes.
    if (Math.floor((nonWhitespace * 3) / 4) - 2 > maxAudioBytes) {
      return true;
    }
  }

  const padding = Math.min(trailingEquals, 2);
  const decodedBytes = Math.max(
    0,
    Math.floor((nonWhitespace * 3) / 4) - padding,
  );
  return decodedBytes > maxAudioBytes;
}

function base64ToFile(
  base64Data: string,
  mimeType: string,
  filename: string,
): File {
  // Decode base64 to binary
  const binaryString = atob(base64Data);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  // Create File object
  return new File([bytes], filename, { type: mimeType });
}

async function extractAudioFromFormData(
  request: Request,
  maxAudioBytes: number,
): Promise<{ file: File } | { error: Response }> {
  const formData = await request.formData();
  let audioFile = formData.get("audio") as File | null;

  if (!audioFile || !(audioFile instanceof File)) {
    const err = TranscriptionErrors.invalidRequest(
      "No audio file found in form data. Please include an 'audio' field.",
    );
    return { error: createErrorResponse(err) };
  }

  if (!isValidAudioType(audioFile.type)) {
    const err = TranscriptionErrors.invalidAudioFormat(
      audioFile.type,
      VALID_AUDIO_TYPES,
    );
    return { error: createErrorResponse(err) };
  }

  if (audioFile.size > maxAudioBytes) {
    return { error: createErrorResponse(TranscriptionErrors.audioTooLong()) };
  }

  // Browser MediaRecorder Blobs often arrive at the server with their
  // `type` field empty (and `application/octet-stream` is also accepted by
  // isValidAudioType for compatibility). OpenAI Whisper rejects files
  // without a recognizable MIME / extension with a 502 "Invalid file
  // format" — even though the bytes themselves are valid WebM Opus.
  // Stamp `audio/webm` (the standard MediaRecorder default in Chromium /
  // Firefox / Safari) so Whisper can pick the right decoder.
  if (!audioFile.type || audioFile.type === "application/octet-stream") {
    audioFile = new File([audioFile], audioFile.name || "recording.webm", {
      type: "audio/webm",
    });
  }

  return { file: audioFile };
}

async function extractAudioFromJson(
  request: Request,
  maxAudioBytes: number,
): Promise<{ file: File } | { error: Response }> {
  let body: Base64AudioInput;

  try {
    body = await request.json();
  } catch {
    const err = TranscriptionErrors.invalidRequest(
      "Request body must be valid JSON",
    );
    return { error: createErrorResponse(err) };
  }

  if (!body.audio || typeof body.audio !== "string") {
    const err = TranscriptionErrors.invalidRequest(
      "Request must include 'audio' field with base64-encoded audio data",
    );
    return { error: createErrorResponse(err) };
  }

  if (!body.mimeType || typeof body.mimeType !== "string") {
    const err = TranscriptionErrors.invalidRequest(
      "Request must include 'mimeType' field (e.g., 'audio/webm')",
    );
    return { error: createErrorResponse(err) };
  }

  if (!isValidAudioType(body.mimeType)) {
    const err = TranscriptionErrors.invalidAudioFormat(
      body.mimeType,
      VALID_AUDIO_TYPES,
    );
    return { error: createErrorResponse(err) };
  }

  const base64Data = stripBase64DataUrlPrefix(body.audio);
  if (exceedsMaxBase64Bytes(base64Data, maxAudioBytes)) {
    return { error: createErrorResponse(TranscriptionErrors.audioTooLong()) };
  }

  try {
    const filename = body.filename || "recording.webm";
    const file = base64ToFile(base64Data, body.mimeType, filename);
    return { file };
  } catch {
    const err = TranscriptionErrors.invalidRequest(
      "Failed to decode base64 audio data",
    );
    return { error: createErrorResponse(err) };
  }
}

interface ProviderErrorMetadata {
  status?: number;
  code?: string;
  type?: string;
  nestedMessage?: string;
}

function getProviderErrorMetadata(error: unknown): ProviderErrorMetadata {
  if (typeof error !== "object" || error === null) {
    return {};
  }

  const err = error as Record<string, unknown>;
  const nested =
    typeof err.error === "object" && err.error !== null
      ? (err.error as Record<string, unknown>)
      : undefined;
  const response =
    typeof err.response === "object" && err.response !== null
      ? (err.response as Record<string, unknown>)
      : undefined;

  const rawStatus = err.status ?? err.statusCode ?? response?.status;
  const status =
    typeof rawStatus === "number" && Number.isInteger(rawStatus)
      ? rawStatus
      : undefined;

  const rawCode = err.code ?? nested?.code;
  const code = typeof rawCode === "string" ? rawCode.toLowerCase() : undefined;

  const rawType = err.type ?? nested?.type;
  const type = typeof rawType === "string" ? rawType.toLowerCase() : undefined;

  const nestedMessage =
    typeof nested?.message === "string" ? nested.message : undefined;

  return { status, code, type, nestedMessage };
}

function isAudioTooShortError(text: string, code?: string): boolean {
  return (
    code === "audio_too_short" ||
    /\btoo short\b/.test(text) ||
    /\bminimum audio (?:length|duration)\b/.test(text)
  );
}

function isAudioTooLongError(text: string, code?: string): boolean {
  return (
    code === "audio_too_long" ||
    code === "payload_too_large" ||
    code === "content_size_limit_exceeded" ||
    /\btoo long\b/.test(text) ||
    /\btoo large\b/.test(text) ||
    /\bpayload too large\b/.test(text) ||
    /\bentity too large\b/.test(text) ||
    /\bmaximum content size\b/.test(text) ||
    /\bexceeds?\b.*\b(?:mb|mib|kb|bytes?|limit|size|length|duration)\b/.test(
      text,
    ) ||
    /\bmax(?:imum)?\s+(?:file\s+|audio\s+)?(?:size|length|duration)\b/.test(
      text,
    ) ||
    /\bfile\s+size\b.*\b(?:limit|exceeded|large|big)\b/.test(text) ||
    /\b(?:audio\s+)?duration\b/.test(text) ||
    /\b(?:audio|file|recording)\s+length\b/.test(text) ||
    /\blength\b.*\b(?:exceed|limit|max|too|large|long)\b/.test(text)
  );
}

function isInvalidAudioFormatError(text: string, code?: string): boolean {
  return (
    code === "invalid_audio_format" ||
    code === "invalid_file_format" ||
    code === "unsupported_media_type" ||
    /\binvalid (?:file |audio |media )?format\b/.test(text) ||
    /\bunrecognized (?:file |audio |media )?format\b/.test(text) ||
    /\bunsupported (?:file |audio |media )?(?:format|type|codec|sample rate)\b/.test(
      text,
    ) ||
    /\bcould not (?:decode|parse) (?:the )?(?:audio|file)\b/.test(text) ||
    /\bcorrupt(?:ed)? (?:audio|file)\b/.test(text)
  );
}

function isRateLimitError(text: string, code?: string, type?: string): boolean {
  return (
    code === "rate_limit_exceeded" ||
    type === "rate_limit_error" ||
    /\brate[\s_-]?limit/.test(text) ||
    /(?<!\bsample\s)(?<!\bbit\s)\brate\b.*\b(?:exceeded|throttl\w*|quota)\b/.test(
      text,
    ) ||
    /\btoo many requests?\b/.test(text) ||
    /\bquota exceeded\b/.test(text) ||
    /\b429\b/.test(text)
  );
}

function isAuthError(text: string, code?: string, type?: string): boolean {
  return (
    code === "invalid_api_key" ||
    code === "authentication_error" ||
    type === "authentication_error" ||
    /\bauthentication/.test(text) ||
    /\bunauthenticated\b/.test(text) ||
    /\bunauthori[zs]ed\b/.test(text) ||
    /\bnot authori[zs]ed\b/.test(text) ||
    /\bauthori[zs]ation\b/.test(text) ||
    /\boauth\b/.test(text) ||
    /\bauth(?:[\s_-]?error)?\b/.test(text) ||
    /\bapi[\s_-]?key\b/.test(text) ||
    /\binvalid[\s_-]?token\b/.test(text) ||
    /\baccess denied\b/.test(text) ||
    /\b401\b/.test(text)
  );
}

function invalidAudioFormatProviderError(
  message: string,
): TranscriptionErrorResponse {
  return {
    error: TranscriptionErrorCode.INVALID_AUDIO_FORMAT,
    message,
    retryable: false,
  };
}

/**
 * Categorize provider errors into appropriate transcription error responses.
 */
export function categorizeProviderError(
  error: unknown,
): TranscriptionErrorResponse {
  const { status, code, type, nestedMessage } = getProviderErrorMetadata(error);
  const message =
    error instanceof Error
      ? error.message || nestedMessage || "Unknown error occurred"
      : nestedMessage || "Unknown error occurred";
  const errorText = (
    error instanceof Error
      ? `${error.name} ${error.message} ${nestedMessage ?? ""} ${code ?? ""} ${type ?? ""}`
      : `${String(error)} ${nestedMessage ?? ""} ${code ?? ""} ${type ?? ""}`
  ).toLowerCase();

  // 1. Prefer structured HTTP status codes when exposed by the provider SDK
  if (status !== undefined) {
    if (status === 429) {
      return TranscriptionErrors.rateLimited();
    }
    if (status === 401 || status === 403) {
      return TranscriptionErrors.authFailed();
    }
    if (status === 413) {
      return TranscriptionErrors.audioTooLong();
    }
    if (status === 415) {
      return invalidAudioFormatProviderError(message);
    }
    if (status === 400 || status === 422) {
      if (isAudioTooShortError(errorText, code)) {
        return TranscriptionErrors.audioTooShort();
      }
      if (isAudioTooLongError(errorText, code)) {
        return TranscriptionErrors.audioTooLong();
      }
      if (isInvalidAudioFormatError(errorText, code)) {
        return invalidAudioFormatProviderError(message);
      }
      if (isRateLimitError(errorText, code, type)) {
        return TranscriptionErrors.rateLimited();
      }
      if (isAuthError(errorText, code, type)) {
        return TranscriptionErrors.authFailed();
      }
      return TranscriptionErrors.invalidRequest(message);
    }
    if (status >= 500) {
      return TranscriptionErrors.providerError(message);
    }
  }

  // 2. Fallback to structured error code/type and message heuristics
  if (isRateLimitError(errorText, code, type)) {
    return TranscriptionErrors.rateLimited();
  }

  if (isAuthError(errorText, code, type)) {
    return TranscriptionErrors.authFailed();
  }

  if (isAudioTooShortError(errorText, code)) {
    return TranscriptionErrors.audioTooShort();
  }

  if (isAudioTooLongError(errorText, code)) {
    return TranscriptionErrors.audioTooLong();
  }

  if (isInvalidAudioFormatError(errorText, code)) {
    return invalidAudioFormatProviderError(message);
  }

  // Default to provider error
  return TranscriptionErrors.providerError(message);
}

export async function handleTranscribe({
  runtime,
  request,
}: HandleTranscribeParameters) {
  try {
    // Check if transcription service is configured
    if (!runtime.transcriptionService) {
      const err = TranscriptionErrors.serviceNotConfigured();
      return createErrorResponse(err);
    }

    const maxAudioBytes = resolveMaxAudioBytes(runtime.transcriptionService);

    // Determine input type based on content-type header
    const contentType = request.headers.get("content-type") || "";

    let extractResult: { file: File } | { error: Response };

    if (contentType.includes("multipart/form-data")) {
      // Handle multipart/form-data (REST mode)
      extractResult = await extractAudioFromFormData(request, maxAudioBytes);
    } else if (contentType.includes("application/json")) {
      // Handle JSON with base64 audio (single-endpoint mode)
      extractResult = await extractAudioFromJson(request, maxAudioBytes);
    } else {
      const err = TranscriptionErrors.invalidRequest(
        "Request must be multipart/form-data or application/json with base64 audio",
      );
      return createErrorResponse(err);
    }

    // Check for extraction errors
    if ("error" in extractResult) {
      return extractResult.error;
    }

    const audioFile = extractResult.file;

    if (audioFile.size > maxAudioBytes) {
      return createErrorResponse(TranscriptionErrors.audioTooLong());
    }

    // Transcribe the audio file
    const transcription = await runtime.transcriptionService.transcribeFile({
      audioFile,
      mimeType: audioFile.type,
      size: audioFile.size,
    });

    return new Response(
      JSON.stringify({
        text: transcription,
        size: audioFile.size,
        type: audioFile.type,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    // Categorize the error for better client-side handling
    return createErrorResponse(categorizeProviderError(error));
  }
}
