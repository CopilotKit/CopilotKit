import {
  ActionExecutionMessage,
  Message,
  ResultMessage,
  TextMessage,
} from "../../graphql/types/converted";
import {
  AIMessage,
  AIMessageChunk,
  BaseMessage,
  BaseMessageChunk,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from "@langchain/core/messages";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { ActionInput } from "../../graphql/inputs/action.input";
import { LangChainReturnType } from "./types";
import { RuntimeEventSubject } from "../events";
import { randomId, convertJsonSchemaToZodSchema } from "@copilotkit/shared";

export function convertMessageToLangChainMessage(
  message: Message,
): BaseMessage {
  if (message.isTextMessage()) {
    if (message.role == "user") {
      return new HumanMessage(message.content);
    } else if (message.role == "assistant") {
      return new AIMessage(message.content);
    } else if (message.role === "system") {
      return new SystemMessage(message.content);
    }
  } else if (message.isActionExecutionMessage()) {
    return new AIMessage({
      content: "",
      tool_calls: [
        {
          id: message.id,
          args: message.arguments,
          name: message.name,
        },
      ],
    });
  } else if (message.isResultMessage()) {
    return new ToolMessage({
      content: message.result,
      tool_call_id: message.actionExecutionId,
      // Carry the tool's identity across. `ToolMessage.name` is the field
      // LangChain consumers route on, and dropping it here left them with
      // no way to tell which tool a result belongs to short of walking back
      // to the matching ActionExecutionMessage themselves.
      name: message.actionName,
    });
  }
}

/**
 * Folds an assistant turn back into one message. A v1 history carries each
 * tool call as its own message (plus an empty text message before them), so
 * parallel calls arrive as several `AIMessage`s in a row. OpenAI rejects that
 * shape: an assistant message with `tool_calls` must be followed directly by
 * the results for each of its calls.
 */
export function mergeAssistantToolCalls(
  messages: BaseMessage[],
): BaseMessage[] {
  const merged: BaseMessage[] = [];
  for (const message of messages) {
    const previous = merged[merged.length - 1];
    if (
      isAIMessage(previous) &&
      isAIMessage(message) &&
      message.tool_calls?.length
    ) {
      merged[merged.length - 1] = new AIMessage({
        content: previous.content || message.content,
        tool_calls: [...(previous.tool_calls ?? []), ...message.tool_calls],
      });
      continue;
    }
    merged.push(message);
  }
  return merged;
}

export function convertActionInputToLangChainTool(
  actionInput: ActionInput,
): any {
  return new DynamicStructuredTool({
    ...actionInput,
    name: actionInput.name,
    description: actionInput.description,
    schema: convertJsonSchemaToZodSchema(
      JSON.parse(actionInput.jsonSchema),
      true,
    ) as z.ZodObject<any>,
    func: async () => {
      return "";
    },
  });
}

interface StreamLangChainResponseParams {
  result: LangChainReturnType;
  eventStream$: RuntimeEventSubject;
  actionExecution?: {
    id: string;
    name: string;
    returnDirect?: boolean;
  };
}

function getConstructorName(object: any): string {
  if (
    object &&
    typeof object === "object" &&
    object.constructor &&
    object.constructor.name
  ) {
    return object.constructor.name;
  }
  return "";
}

function isAIMessage(message: any): message is AIMessage {
  return Object.prototype.toString.call(message) === "[object AIMessage]";
}

function isAIMessageChunk(message: any): message is AIMessageChunk {
  return Object.prototype.toString.call(message) === "[object AIMessageChunk]";
}

function isBaseMessageChunk(message: any): message is BaseMessageChunk {
  return (
    Object.prototype.toString.call(message) === "[object BaseMessageChunk]"
  );
}

function maybeSendActionExecutionResultIsMessage(
  eventStream$: RuntimeEventSubject,
  actionExecution?: { id: string; name: string },
) {
  // language models need a result after the function call
  // we simply let them know that we are sending a message
  if (actionExecution) {
    eventStream$.sendActionExecutionResult({
      actionExecutionId: actionExecution.id,
      actionName: actionExecution.name,
      result: "Sending a message",
    });
  }
}

export async function streamLangChainResponse({
  result,
  eventStream$,
  actionExecution,
}: StreamLangChainResponseParams) {
  // We support several types of return values from LangChain functions:

  // 1. string

  if (typeof result === "string") {
    // LangChainAdapter never passes `actionExecution`, so a plain string
    // reply read `.id` off `undefined` here and the documented string return
    // type always failed.
    if (actionExecution) {
      eventStream$.sendActionExecutionResult({
        actionExecutionId: actionExecution.id,
        actionName: actionExecution.name,
        result: result,
      });
    }
    if (!actionExecution || actionExecution.returnDirect) {
      // Just send one chunk with the string as the content.
      eventStream$.sendTextMessage(randomId(), result);
    }
  }

  // 2. AIMessage
  // Send the content and function call of the AIMessage as the content of the chunk.
  else if (isAIMessage(result)) {
    maybeSendActionExecutionResultIsMessage(eventStream$, actionExecution);

    const text = contentToText(result.content);
    if (text) {
      eventStream$.sendTextMessage(randomId(), text);
    }
    for (const toolCall of result.tool_calls) {
      eventStream$.sendActionExecution({
        actionExecutionId: toolCall.id || randomId(),
        actionName: toolCall.name,
        args: JSON.stringify(toolCall.args),
      });
    }
  }

  // 3. BaseMessageChunk
  // Send the content and function call of the AIMessage as the content of the chunk.
  else if (isBaseMessageChunk(result)) {
    maybeSendActionExecutionResultIsMessage(eventStream$, actionExecution);

    const text = contentToText(result.lc_kwargs?.content);
    if (text) {
      eventStream$.sendTextMessage(randomId(), text);
    }
    if (result.lc_kwargs?.tool_calls) {
      for (const toolCall of result.lc_kwargs?.tool_calls) {
        eventStream$.sendActionExecution({
          actionExecutionId: toolCall.id || randomId(),
          actionName: toolCall.name,
          args: JSON.stringify(toolCall.args),
        });
      }
    }
  }

  // 4. IterableReadableStream
  // Stream the result of the LangChain function.
  else if (result && "getReader" in result) {
    maybeSendActionExecutionResultIsMessage(eventStream$, actionExecution);

    let reader = result.getReader();
    // Cancelling the reader ends the pending read and stops the model stream,
    // so a stopped run does not keep streaming (and billing) in the background.
    const cancelReader = () => {
      void reader.cancel().catch(() => {});
    };
    eventStream$.signal?.addEventListener("abort", cancelReader, {
      once: true,
    });
    // An abort that happened before the listener was added never fires it.
    if (eventStream$.signal?.aborted) cancelReader();

    let mode: "function" | "message" | null = null;
    let currentMessageId: string;
    // The tool call that was started and not yet ended. `toolCallId` below is
    // the id of the chunk being read, which has already moved on to the next
    // call when a new id arrives, or is undefined once the stream is done.
    let openToolCallId: string | undefined;

    // The call being streamed, followed by the calls held back behind it. Some
    // models start several parallel calls in one chunk and then mix their args,
    // but the events of one call must end before the next call starts. `args`
    // are the pieces that were not sent yet.
    let toolCalls: {
      id: string;
      index: number | undefined;
      name: string | undefined;
      args: string[];
      parentMessageId: string | undefined;
    }[] = [];

    const endToolCalls = () => {
      if (mode === "function") {
        mode = null;
        eventStream$.sendActionExecutionEnd({
          actionExecutionId: openToolCallId,
        });
        openToolCallId = undefined;
      }
      for (const { id, name, args, parentMessageId } of toolCalls.splice(1)) {
        if (!name) continue;
        eventStream$.sendActionExecutionStart({
          actionExecutionId: id,
          actionName: name,
          parentMessageId,
        });
        for (const piece of args) {
          eventStream$.sendActionExecutionArgs({
            actionExecutionId: id,
            args: piece,
          });
        }
        eventStream$.sendActionExecutionEnd({ actionExecutionId: id });
      }
    };

    while (true) {
      try {
        const { done, value } = await reader.read();

        let toolCallName: string | undefined = undefined;
        let toolCallId: string | undefined = undefined;
        let toolCallArgs: string | undefined = undefined;
        let hasToolCall: boolean = false;
        let content = contentToText(value?.content);

        if (isAIMessageChunk(value)) {
          const chunks = value.tool_call_chunks ?? [];
          for (const [i, chunk] of chunks.entries()) {
            // Without an index, parallel calls could not be told apart.
            const index = chunk.index ?? (chunks.length > 1 ? i : undefined);
            // Differentiate when calling the same tool but with different index
            const id =
              chunk.id && index != null ? `${chunk.id}-idx-${index}` : chunk.id;
            // The newest match, because an index can be used again by a later call.
            let call = toolCalls
              .filter((c) =>
                id
                  ? c.id === id
                  : index == null || c.index == null || c.index === index,
              )
              .at(-1);
            if (!call) {
              // An index that no call has belongs to a call that started with
              // no tool call chunk (e.g. Anthropic server tools, OpenAI custom
              // tools). It is not an action, so its deltas are dropped.
              if (!id) continue;
              call = {
                id,
                index,
                name: undefined,
                args: [],
                parentMessageId: value.lc_kwargs?.id,
              };
              // A call without a name is never started, so nothing waits for it.
              if (hasToolCall && toolCalls[0].name) {
                toolCalls.push(call);
              } else {
                endToolCalls();
                toolCalls = [call];
              }
            }
            hasToolCall = true;
            if (chunk.name) call.name = chunk.name;
            if (chunk.args) call.args.push(chunk.args);
          }
          if (hasToolCall) {
            toolCallName = toolCalls[0].name;
            toolCallId = toolCalls[0].id;
            if (toolCallName)
              toolCallArgs = toolCalls[0].args.splice(0).join("");
          }
          // Only dropped deltas: the open call may still get more args.
          if (chunks.length > 0 && !hasToolCall && !content) continue;
        } else if (isBaseMessageChunk(value)) {
          let chunk = value.additional_kwargs?.tool_calls?.[0];
          toolCallName = chunk?.function?.name;
          toolCallId = chunk?.id;
          toolCallArgs = chunk?.function?.arguments;
          hasToolCall = chunk?.function != undefined;
        }

        // When switching from message to function or vice versa,
        // send the respective end event.
        // If toolCallName is defined, it means a new tool call starts.
        if (mode === "message" && (toolCallId || done)) {
          // Text that shares its chunk with a new tool call ends this message.
          if (hasToolCall && content) {
            eventStream$.sendTextMessageContent({
              messageId: currentMessageId,
              content,
            });
            content = "";
          }
          mode = null;
          eventStream$.sendTextMessageEnd({ messageId: currentMessageId });
        } else if (!hasToolCall || done) {
          endToolCalls();
        }

        if (done) {
          break;
        }

        // A legacy additional_kwargs chunk with a new id ends the open call. Its
        // deltas carry no id after the first one.
        if (
          mode === "function" &&
          toolCallId &&
          toolCallId !== openToolCallId
        ) {
          endToolCalls();
        }

        // If we send a new message type, send the appropriate start event.
        if (mode === null) {
          if (hasToolCall && toolCallId && toolCallName) {
            // The text of this chunk would be lost once the call is open.
            if (content) eventStream$.sendTextMessage(randomId(), content);
            mode = "function";
            openToolCallId = toolCallId;
            eventStream$.sendActionExecutionStart({
              actionExecutionId: toolCallId,
              actionName: toolCallName,
              parentMessageId: value.lc_kwargs?.id,
            });
          } else if (content) {
            mode = "message";
            currentMessageId = randomId();
            eventStream$.sendTextMessageStart({ messageId: currentMessageId });
          }
        }

        // send the content events
        if (mode === "message" && content) {
          eventStream$.sendTextMessageContent({
            messageId: currentMessageId,
            content,
          });
        } else if (mode === "function" && toolCallArgs) {
          eventStream$.sendActionExecutionArgs({
            actionExecutionId: toolCallId,
            args: toolCallArgs,
          });
        }
      } catch (error) {
        console.error("Error reading from stream", error);
        // Held calls are not sent, since their args may be incomplete.
        break;
      }
    }
    eventStream$.signal?.removeEventListener("abort", cancelReader);
  } else if (actionExecution) {
    eventStream$.sendActionExecutionResult({
      actionExecutionId: actionExecution.id,
      actionName: actionExecution.name,
      result: encodeResult(result),
    });
  }

  // unsupported type
  else {
    throw new Error("Invalid return type from LangChain function.");
  }

  eventStream$.complete();
}

/**
 * Message content as plain text. Some providers (Anthropic) return an array of
 * content parts, where text sits next to `tool_use` and other parts.
 */
function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part?.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .join("");
}

function encodeResult(result: any): string {
  if (result === undefined) {
    return "";
  } else if (typeof result === "string") {
    return result;
  } else {
    return JSON.stringify(result);
  }
}
