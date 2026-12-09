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

type TranscriptionRequestParams = Parameters<
  OpenAI["audio"]["transcriptions"]["create"]
>[0];

/** "gpt-transcribe" reads the language hint from `languages`, not `language`. */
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
    // OpenAI's speech-to-text guide: for `gpt-transcribe`, `languages` replaces the
    // singular `language` field, and a request must not send both. Every other model
    // takes `language` only. The assertion lets the hint travel on either shape while
    // the installed `openai` types still describe the older field.
    const languageHint = this.language
      ? readsLanguagesField(this.model)
        ? { languages: [this.language] }
        : { language: this.language }
      : undefined;
    const response = await this.openai.audio.transcriptions.create({
      file: options.audioFile,
      model: this.model,
      ...(languageHint as Partial<TranscriptionRequestParams> | undefined),
      ...(this.prompt && { prompt: this.prompt }),
      ...(this.temperature !== undefined && { temperature: this.temperature }),
    });
    return response.text;
  }
}
