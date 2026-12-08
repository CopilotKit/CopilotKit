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
   * being served on 2027-02-26. Only pass one of those explicitly if you
   * depend on something they alone provide, such as word-level timestamps or
   * SRT/VTT output.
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
    const response = await this.openai.audio.transcriptions.create({
      file: options.audioFile,
      model: this.model,
      ...(this.language && { language: this.language }),
      ...(this.prompt && { prompt: this.prompt }),
      ...(this.temperature !== undefined && { temperature: this.temperature }),
    });
    return response.text;
  }
}
