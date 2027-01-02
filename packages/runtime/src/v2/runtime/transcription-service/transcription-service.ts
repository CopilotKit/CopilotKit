export interface TranscribeFileOptions {
  audioFile: File;
  /** MIME type of the audio file */
  mimeType?: string;
  /** Size of the audio file in bytes */
  size?: number;
}

export abstract class TranscriptionService {
  /**
   * Maximum allowed audio size in bytes.
   * When omitted, the transcribe handler defaults to 25 MB (25 * 1024 * 1024).
   */
  maxAudioBytes?: number;

  abstract transcribeFile(options: TranscribeFileOptions): Promise<string>;
}
