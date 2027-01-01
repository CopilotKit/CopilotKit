import { expect, test, vi } from "vitest";
import { buildContentParts } from "./content-parts.js";
import type { ChannelFileRef } from "./delivery-files.js";

test("logs a bounded managed-asset restore outcome and duration", async () => {
  const log = vi.fn();

  await expect(
    buildContentParts(
      [
        {
          handle: "asset_01",
          filename: "diagram.png",
          mimeType: "image/png",
        },
      ],
      vi.fn().mockResolvedValue({
        bytes: new Uint8Array([137, 80, 78, 71]),
        mimeType: "image/png",
      }),
      log,
    ),
  ).resolves.toHaveLength(1);

  expect(log).toHaveBeenCalledWith("channel managed asset restore", {
    outcome: "restored",
    code: "asset_restored",
    durationMs: expect.any(Number),
    byteSize: 4,
  });
});

test("logs a bounded restore failure without raw error details", async () => {
  const log = vi.fn();

  await buildContentParts(
    [
      {
        handle: "asset_01",
        filename: "diagram.png",
        mimeType: "image/png",
      },
    ],
    vi.fn().mockRejectedValue(new Error("secret provider response")),
    log,
  );

  expect(log).toHaveBeenCalledWith("channel managed asset restore", {
    outcome: "failed",
    code: "asset_restore_failed",
    durationMs: expect.any(Number),
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain(
    "secret provider response",
  );
});

test("records only the media file that produced each hydrated data part", async () => {
  const dataPartRefs = new Map<string, ChannelFileRef[]>();
  const parts = await buildContentParts(
    [
      { handle: "asset_01", filename: "notes.txt", mimeType: "text/plain" },
      { handle: "asset_02", filename: "diagram.png", mimeType: "image/png" },
      { handle: "asset_03", filename: "copy.png", mimeType: "image/png" },
    ],
    vi.fn(async (handle: string) => ({
      bytes:
        handle === "asset_01"
          ? new Uint8Array([104, 105])
          : new Uint8Array([137, 80, 78, 71]),
    })),
    undefined,
    dataPartRefs,
  );

  expect(parts).toHaveLength(3);
  expect([...dataPartRefs.keys()]).toEqual(["iVBORw=="]);
  expect(dataPartRefs.get("iVBORw==")).toEqual([
    { handle: "asset_02", filename: "diagram.png", mimeType: "image/png" },
    { handle: "asset_03", filename: "copy.png", mimeType: "image/png" },
  ]);
});
