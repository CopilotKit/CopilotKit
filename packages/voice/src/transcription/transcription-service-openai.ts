import {
  TranscribeFileOptions,
  TranscriptionService,
} from "@copilotkit/runtime/v2";
import OpenAI from "openai";

/**
 * Configuration options for the OpenAI transcription service.
 */
export interface TranscriptionServiceOpenAIConfig {
  /** OpenAI client instance. */
  openai: OpenAI;
  /**
   * Transcription model to use. Defaults to "gpt-transcribe", the model
   * OpenAI recommends for file transcription.
   *
   * "whisper-1" and the "gpt-4o-transcribe" family are deprecated and stop
   * being served on 2027-02-26. Pass one of them explicitly only if you depend
   * on something they alone provide. This service returns plain text only: for
   * word-level timestamps or SRT/VTT, call the OpenAI client directly.
   */
  model?: string;
  /**
   * Language of the audio in ISO-639-1 format (e.g., "en", "de", "fr").
   * Providing the language improves accuracy and latency.
   */
  language?: string;
  /**
   * Optional text to guide the model's style or continue a previous segment.
   * Should match the audio language.
   */
  prompt?: string;
  /**
   * Sampling temperature between 0 and 1.
   * Lower values are more deterministic, higher values more creative.
   */
  temperature?: number;
}

type TranscriptionCreateParams = Parameters<
  OpenAI["audio"]["transcriptions"]["create"]
>[0];
/** Streaming is never requested, so drop it and keep the plain request. */
type TranscriptionRequestParams = Omit<TranscriptionCreateParams, "stream">;

/** `gpt-transcribe` reads the hint from `languages`, not `language`. */
function readsLanguagesField(model: string): boolean {
  return model.startsWith("gpt-transcribe");
}

export class TranscriptionServiceOpenAI extends TranscriptionService {
  private openai: OpenAI;
  private model: string;
  private language?: string;
  private prompt?: string;
  private temperature?: number;

  constructor(config: TranscriptionServiceOpenAIConfig) {
    super();
    this.openai = config.openai ?? new OpenAI();
    this.model = config.model ?? "gpt-transcribe";
    this.language = config.language;
    this.prompt = config.prompt;
    this.temperature = config.temperature;
  }

  async transcribeFile(options: TranscribeFileOptions): Promise<string> {
    // OpenAI's guide: `gpt-transcribe` takes `languages` instead of
    // `language`, and a request must not send both; every other model
    // takes `language` alone. `languages` is newer than the `openai@5`
    // types this package pins, so only that field is widened, not the
    // whole request.
    const request: TranscriptionRequestParams = {
      file: options.audioFile,
      model: this.model,
    };
    if (this.language) {
      if (readsLanguagesField(this.model)) {
        (request as { languages?: string[] }).languages = [this.language];
      } else {
        request.language = this.language;
      }
    }
    if (this.prompt) request.prompt = this.prompt;
    if (this.temperature !== undefined) request.temperature = this.temperature;
    const response = await this.openai.audio.transcriptions.create(request);
    return response.text;
  }
}
