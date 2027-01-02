import React, { StrictMode } from "react";
import { render, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CopilotChatInput } from "../CopilotChatInput";
import {
  CopilotChatAudioRecorder,
  type AudioRecorderRef,
} from "../CopilotChatAudioRecorder";
import { CopilotChatConfigurationProvider } from "../../../providers/CopilotChatConfigurationProvider";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeStream() {
  const track = {
    readyState: "live" as "live" | "ended",
    stop: vi.fn(function (this: { readyState: string }) {
      this.readyState = "ended";
    }),
  };
  return {
    track,
    stream: {
      getTracks: () => [track],
    } as unknown as MediaStream,
  };
}

describe("CopilotChatAudioRecorder StrictMode & async cancellation", () => {
  const startedRecorders: Array<{ stream: MediaStream; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; state: string }> = [];

  beforeEach(() => {
    startedRecorders.length = 0;

    // Minimal canvas 2d context mock for jsdom
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      scale: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D);

    // Mock AudioContext
    (globalThis as any).AudioContext = class {
      state = "running";
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createAnalyser = vi.fn(() => ({
        fftSize: 2048,
        getByteTimeDomainData: vi.fn(),
      }));
      close = vi.fn(async () => {
        this.state = "closed";
      });
    };

    // Mock MediaRecorder
    class FakeMediaRecorder {
      static isTypeSupported = vi.fn(() => true);
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      stream: MediaStream;
      start = vi.fn(() => {
        this.state = "recording";
      });
      stop = vi.fn(() => {
        this.state = "inactive";
        this.onstop?.();
      });
      constructor(stream: MediaStream) {
        this.stream = stream;
        startedRecorders.push(this);
      }
    }
    (globalThis as any).MediaRecorder = FakeMediaRecorder;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the active stream live and starts MediaRecorder in React StrictMode when getUserMedia resolves after remount", async () => {
    const deferreds: Deferred<MediaStream>[] = [];
    const streams: ReturnType<typeof createFakeStream>[] = [];

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(() => {
          const d = createDeferred<MediaStream>();
          deferreds.push(d);
          return d.promise;
        }),
      },
    });

    render(
      <StrictMode>
          <CopilotChatConfigurationProvider threadId="strict-thread">
            <CopilotChatInput mode="transcribe" />
          </CopilotChatConfigurationProvider>
      </StrictMode>,
    );

    // StrictMode runs mount -> cleanup -> remount, triggering two getUserMedia calls.
    expect(deferreds.length).toBeGreaterThanOrEqual(2);

    // Resolve the first (superseded) and second (active) getUserMedia promises.
    await act(async () => {
      for (const d of deferreds) {
        const fake = createFakeStream();
        streams.push(fake);
        d.resolve(fake.stream);
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    // The superseded stream from mount #1 must be stopped so no mic track leaks.
    expect(streams[0]!.track.stop).toHaveBeenCalledTimes(1);
    expect(streams[0]!.track.readyState).toBe("ended");

    // The active stream from remount #2 must stay live and be recording.
    const activeStream = streams[streams.length - 1]!;
    expect(activeStream.track.readyState).toBe("live");
    expect(startedRecorders.length).toBe(1);
    expect(startedRecorders[0]!.stream).toBe(activeStream.stream);
    expect(startedRecorders[0]!.start).toHaveBeenCalledTimes(1);
  });

  it("stops the microphone stream and skips MediaRecorder if disposed before getUserMedia resolves", async () => {
    const deferred = createDeferred<MediaStream>();
    const fake = createFakeStream();

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(() => deferred.promise),
      },
    });

    const ref = React.createRef<AudioRecorderRef>();
    render(<CopilotChatAudioRecorder ref={ref} />);

    let startPromise!: Promise<void>;
    await act(async () => {
      startPromise = ref.current!.start();
      // Dispose (cancel) before getUserMedia resolves
      ref.current!.dispose();
      deferred.resolve(fake.stream);
      await startPromise;
    });

    expect(fake.track.stop).toHaveBeenCalledTimes(1);
    expect(fake.track.readyState).toBe("ended");
    expect(startedRecorders.length).toBe(0);
    expect(ref.current!.state).toBe("idle");
  });
});
