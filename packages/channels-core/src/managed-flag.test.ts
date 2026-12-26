import { describe, test, expect } from "vitest";
import { createChannel } from "./create-channel.js";

describe("createChannel managed flag", () => {
  test("a channel is managed by default", () => {
    const channel = createChannel({ identifyUser: "platform", name: "a" });
    expect(channel.managed).toBe(true);
  });

  test("managed:false is exposed on the channel", () => {
    const channel = createChannel({
      identifyUser: "platform",
      name: "a",
      managed: false,
    });
    expect(channel.managed).toBe(false);
  });
});
