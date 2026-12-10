import { randomUUID } from "node:crypto";
import { runCopilotAcp } from "../copilot-acp-client.mjs";

const providerID = "copilot-acp";
const modelID = "copilot-cli";
const copilotPath = process.env.COPILOT_CLI_PATH || "copilot";
const workspace = process.cwd();

function partText(part) {
  if (part.type === "text") return part.text;
  if (part.type === "reasoning") return `[Reasoning]\n${part.text}`;
  if (part.type === "tool-call") {
    return `[Tool call: ${part.toolName}]\n${JSON.stringify(part.input)}`;
  }
  if (part.type === "tool-result") {
    return `[Tool result: ${part.toolName}]\n${JSON.stringify(part.output)}`;
  }
  if (part.type === "tool-approval-response") {
    return `[Tool approval: ${part.approved ? "approved" : "denied"}]${part.reason ? ` ${part.reason}` : ""}`;
  }
  throw new Error(`Copilot ACP model adapter does not support ${part.type} prompt content.`);
}

function serializePrompt(prompt) {
  return prompt.map((message) => {
    if (message.role === "system") return `[SYSTEM]\n${message.content}`;
    return `[${message.role.toUpperCase()}]\n${message.content.map(partText).join("\n")}`;
  }).join("\n\n");
}

function usage() {
  return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  };
}

function finishReason(reason) {
  return {
    unified: reason === "cancelled" ? "other" : "stop",
    raw: reason,
  };
}

function appendPermissionNote(text, denied) {
  return denied.length === 0
    ? text
    : `${text}\n\nAdapter note: ${denied.length} unapproved tool request(s) were rejected.`;
}

function createLanguageModel(requestedModelID) {
  return {
    specificationVersion: "v3",
    provider: providerID,
    modelId: requestedModelID,
    supportedUrls: {},
    async doGenerate(options) {
      const requestPrompt = [
        "You are answering an OpenCode model request through the Copilot CLI Agent Client Protocol. " +
          "Complete the user's task directly in the current workspace. You may read and edit workspace files, " +
          "but do not run shell commands; unapproved ACP tool requests are rejected.",
        "",
        serializePrompt(options.prompt),
      ].join("\n");
      const result = await runCopilotAcp({
        cwd: workspace,
        prompt: requestPrompt,
        copilotPath,
        allowWrite: true,
        clientName: "opencode-copilot-model",
        signal: options.abortSignal,
      });

      return {
        content: [{ type: "text", text: appendPermissionNote(result.text, result.denied) }],
        finishReason: finishReason(result.stopReason),
        usage: usage(),
        warnings: [],
        response: {
          id: result.sessionId,
          timestamp: new Date(),
          modelId,
        },
      };
    },
    async doStream(options) {
      const messageId = randomUUID();
      const abortController = new AbortController();
      const stream = new ReadableStream({
        start(controller) {
          let cancelled = false;
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: messageId });

          void runCopilotAcp({
            cwd: workspace,
            prompt: [
              "You are answering an OpenCode model request through the Copilot CLI Agent Client Protocol. " +
                "Complete the user's task directly in the current workspace. You may read and edit workspace files, " +
                "but do not run shell commands; unapproved ACP tool requests are rejected.",
              "",
              serializePrompt(options.prompt),
            ].join("\n"),
            copilotPath,
            allowWrite: true,
            clientName: "opencode-copilot-model",
            signal: abortController.signal,
            onText(delta) {
              if (!cancelled) controller.enqueue({ type: "text-delta", id: messageId, delta });
            },
          }).then(
            (result) => {
              if (cancelled) return;
              if (result.denied.length > 0) {
                controller.enqueue({
                  type: "text-delta",
                  id: messageId,
                  delta: `\n\nAdapter note: ${result.denied.length} unapproved tool request(s) were rejected.`,
                });
              }
              controller.enqueue({ type: "text-end", id: messageId });
              controller.enqueue({
                type: "finish",
                finishReason: finishReason(result.stopReason),
                usage: usage(),
              });
              controller.close();
            },
            (error) => {
              if (cancelled) return;
              controller.enqueue({ type: "error", error });
              controller.close();
            },
          );
        },
        cancel() {
          abortController.abort();
        },
      });

      return { stream };
    },
  };
}

export default {
  id: "copilot-acp-provider",
  async setup(context) {
    await context.aisdk.hook("sdk", (input) => {
      if (input.model.providerID === providerID && input.model.id === modelID) {
        input.sdk = {
          languageModel: (requestedModelID) => createLanguageModel(requestedModelID),
        };
      }
    });
  },
};
