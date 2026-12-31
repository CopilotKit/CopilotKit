import { createRef } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AudioRecorderError,
  CopilotChatAudioRecorder,
} from "../CopilotChatAudioRecorder";
import type { AudioRecorderRef } from "../CopilotChatAudioRecorder";

function makeStream() {
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
  return { stream, stop };
}

describe("CopilotChatAudioRecorder", () => {
  let getUserMedia: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getUserMedia = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal(
      "AudioContext",
      class {
        state = "running";
        createMediaStreamSource() {
          return { connect: vi.fn() };
        }
        createAnalyser() {
          return { fftSize: 2048, getByteTimeDomainData: vi.fn() };
        }
        close() {
          return Promise.resolve();
        }
      },
    );
    vi.stubGlobal(
      "MediaRecorder",
      class {
        static isTypeSupported() {
          return false;
        }
        state = "inactive";
        mimeType = "audio/webm";
        ondataavailable: ((e: { data: Blob }) => void) | null = null;
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
        }
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects overlapping start() calls without requesting a second microphone stream", async () => {
    const first = makeStream();
    let resolveMedia!: (stream: MediaStream) => void;
    getUserMedia.mockImplementation(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveMedia = resolve;
        }),
    );

    const ref = createRef<AudioRecorderRef>();
    render(<CopilotChatAudioRecorder ref={ref} />);

    let results!: PromiseSettledResult<void>[];
    await act(async () => {
      const pending = Promise.allSettled([
        ref.current!.start(),
        ref.current!.start(),
      ]);
      resolveMedia(first.stream);
      results = await pending;
    });

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]?.status).toBe("rejected");
    if (results[1]?.status === "rejected") {
      expect(results[1].reason).toBeInstanceOf(AudioRecorderError);
      expect(results[1].reason.message).toBe("Recorder is already active");
    }
    expect(first.stop).not.toHaveBeenCalled();
  });

  it("clears the in-flight guard after NotAllowedError so start() can retry", async () => {
    const permissionError = Object.assign(new Error("denied"), {
      name: "NotAllowedError",
    });
    const stream = makeStream();
    getUserMedia
      .mockRejectedValueOnce(permissionError)
      .mockResolvedValueOnce(stream.stream);

    const ref = createRef<AudioRecorderRef>();
    render(<CopilotChatAudioRecorder ref={ref} />);

    await act(async () => {
      await expect(ref.current!.start()).rejects.toThrow(
        "Microphone permission denied",
      );
    });
    await act(async () => {
      await expect(ref.current!.start()).resolves.toBeUndefined();
    });

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(ref.current!.state).toBe("recording");
  });
});
