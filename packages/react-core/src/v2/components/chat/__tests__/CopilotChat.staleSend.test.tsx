import React from "react";
import {
  CopilotKitCore,
  IntelligenceThreadHistoryChangedError,
} from "@copilotkit/core";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  MockStepwiseAgent,
  renderWithCopilotKit,
} from "../../../__tests__/utils/test-helpers";
import { CopilotChat } from "../CopilotChat";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("restores the rejected composer draft and uploaded file, then refreshes and sends once", async () => {
  const retained = {
    id: "kept",
    role: "assistant",
    content: "The original reply.",
  } as const;
  const peer = {
    id: "peer",
    role: "assistant",
    content: "Another viewer's reply.",
  } as const;
  const connect = vi
    .spyOn(CopilotKitCore.prototype, "connectAgent")
    .mockImplementationOnce(async ({ agent }) => {
      agent.setMessages([retained]);
      return { result: undefined, newMessages: [] };
    })
    .mockImplementation(async ({ agent }) => {
      agent.setMessages([retained, peer]);
      return { result: undefined, newMessages: [] };
    });
  const conflict = new IntelligenceThreadHistoryChangedError("test-thread");
  const send = vi
    .spyOn(CopilotKitCore.prototype, "runAgent")
    .mockRejectedValueOnce(conflict)
    .mockResolvedValue({ result: undefined, newMessages: [] });
  const upload = vi.fn(async () => ({
    type: "url" as const,
    value: "https://example.test/draft.png",
  }));
  const { container } = renderWithCopilotKit({
    agent: new MockStepwiseAgent(),
    children: (
      <CopilotChat
        threadId="test-thread"
        welcomeScreen={false}
        attachments={{ enabled: true, onUpload: upload }}
      />
    ),
  });
  await screen.findByText(retained.content);
  const file = new File(["image"], "draft.png", { type: "image/png" });
  const picker =
    container.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(picker, { target: { files: [file] } });
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  const draft = "  Keep the first line.\nKeep the second.  ";
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: draft } });
  fireEvent.keyDown(input, { key: "Enter" });

  expect((await screen.findByRole("alert")).textContent).toContain(
    "Your message wasn’t sent",
  );
  expect((input as HTMLTextAreaElement).value).toBe(draft);
  const agent = send.mock.calls[0]![0].agent;
  expect(agent.messages).toEqual([retained]);
  const retry = screen.getByRole("button", { name: "Refresh and send" });
  await act(async () => {
    retry.click();
    retry.click();
  });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect.mock.calls[1]![0].intelligenceRunHistory).toBe("paged");
  expect(agent.messages.slice(0, 2)).toEqual([retained, peer]);
  expect(agent.messages).toHaveLength(3);
  expect(agent.messages[2]).toMatchObject({
    role: "user",
    content: [
      { type: "text", text: draft.trim() },
      {
        type: "image",
        source: { type: "url", value: "https://example.test/draft.png" },
      },
    ],
  });
  expect(upload).toHaveBeenCalledTimes(1);
  expect((input as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps a newer draft separate and retries the original once a failed refresh can complete", async () => {
  const saved = {
    id: "baseline",
    role: "assistant",
    content: "A saved message.",
  } as const;
  const connect = vi
    .spyOn(CopilotKitCore.prototype, "connectAgent")
    .mockImplementationOnce(async ({ agent }) => {
      agent.setMessages([saved]);
      return { result: undefined, newMessages: [] };
    })
    .mockRejectedValueOnce(new Error("temporarily offline"))
    .mockImplementation(async ({ agent }) => {
      agent.setMessages([saved]);
      return { result: undefined, newMessages: [] };
    });
  let rejectSend!: (error: Error) => void;
  const send = vi
    .spyOn(CopilotKitCore.prototype, "runAgent")
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    )
    .mockResolvedValue({ result: undefined, newMessages: [] });
  renderWithCopilotKit({
    agent: new MockStepwiseAgent(),
    children: <CopilotChat threadId="test-thread" welcomeScreen={false} />,
  });
  await screen.findByText(saved.content);
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(input, { target: { value: "First draft" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  fireEvent.change(input, { target: { value: "Next draft" } });
  await act(async () =>
    rejectSend(new IntelligenceThreadHistoryChangedError("test-thread")),
  );
  expect(input.value).toBe("Next draft");
  expect(screen.getByText("First draft")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Refresh and send" }));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain("Couldn’t refresh"),
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(input.value).toBe("Next draft");
  fireEvent.click(screen.getByRole("button", { name: "Refresh and send" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(connect).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[1]![0].agent.messages.at(-1)?.content).toBe(
    "First draft",
  );
  expect(input.value).toBe("Next draft");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("leaves an unrelated run error on its existing path", async () => {
  vi.spyOn(CopilotKitCore.prototype, "connectAgent").mockResolvedValue({
    result: undefined,
    newMessages: [],
  });
  const send = vi
    .spyOn(CopilotKitCore.prototype, "runAgent")
    .mockRejectedValue(new Error("Thread history changed"));
  renderWithCopilotKit({
    agent: new MockStepwiseAgent(),
    children: <CopilotChat threadId="test-thread" welcomeScreen={false} />,
  });
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(input, { target: { value: "An ordinary send" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]![0].agent.messages.at(-1)?.content).toBe(
    "An ordinary send",
  );
  expect(screen.queryByRole("button", { name: "Refresh and send" })).toBeNull();
  expect(input.value).toBe("");
});

it("does not carry a rejected draft or its recovery action into another thread", async () => {
  vi.spyOn(CopilotKitCore.prototype, "connectAgent").mockResolvedValue({
    result: undefined,
    newMessages: [],
  });
  vi.spyOn(CopilotKitCore.prototype, "runAgent").mockRejectedValue(
    new IntelligenceThreadHistoryChangedError("first"),
  );
  function Threads() {
    const [thread, setThread] = React.useState("first");
    return (
      <>
        <button onClick={() => setThread("second")}>Other conversation</button>
        <CopilotChat threadId={thread} welcomeScreen={false} />
      </>
    );
  }
  renderWithCopilotKit({
    agent: new MockStepwiseAgent(),
    children: <Threads />,
  });
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(input, {
    target: { value: "Only for the first conversation" },
  });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByRole("alert");
  expect(input.value).toBe("Only for the first conversation");
  fireEvent.click(screen.getByRole("button", { name: "Other conversation" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect((await screen.findByRole<HTMLTextAreaElement>("textbox")).value).toBe(
    "",
  );
});

it("keeps a second queued Enter as a draft when the first send is rejected", async () => {
  vi.spyOn(CopilotKitCore.prototype, "connectAgent").mockResolvedValue({
    result: undefined,
    newMessages: [],
  });
  let rejectFirst!: (error: Error) => void;
  const send = vi
    .spyOn(CopilotKitCore.prototype, "runAgent")
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    )
    .mockResolvedValue({ result: undefined, newMessages: [] });
  renderWithCopilotKit({
    agent: new MockStepwiseAgent(),
    children: <CopilotChat threadId="test-thread" welcomeScreen={false} />,
  });
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(input, { target: { value: "First submission" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  fireEvent.change(input, { target: { value: "Second submission" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await act(async () =>
    rejectFirst(new IntelligenceThreadHistoryChangedError("test-thread")),
  );
  expect(input.value).toBe("First submission");
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Refresh and send" }));
  await waitFor(() => expect(input.value).toBe("Second submission"));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]![0].agent.messages.at(-1)?.content).toBe(
    "First submission",
  );
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(send.mock.calls[2]![0].agent.messages.at(-1)?.content).toBe(
    "Second submission",
  );
});
