import { createInterface } from "node:readline";
import { runCopilotAcp, stopCopilotAcpChildren } from "./copilot-acp-client.mjs";

const MCP_PROTOCOL_VERSION = "2025-11-25";
const TOOL_NAME = "delegate_to_copilot";
const MAX_TASK_LENGTH = 20_000;

let activeCall = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendMcpError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 2000);
}

async function delegateToCopilot(task) {
  const prompt = [
    "Work only in the current OpenCode workspace. You may read and edit workspace files. " +
      "Do not run shell commands; this bridge rejects unapproved tool requests. " +
      "If a command is needed, explain it in your final response.",
    "",
    task.trim(),
  ].join("\n");
  const result = await runCopilotAcp({
    cwd: process.cwd(),
    prompt,
    clientName: "opencode-copilot-mcp",
  });
  const deniedNote =
    result.denied.length > 0
      ? `\n\nBridge note: ${result.denied.length} unapproved tool request(s) were rejected.`
      : "";
  const stopNote =
    result.stopReason === "cancelled"
      ? "\n\nBridge note: Copilot reported that the task was cancelled."
      : "";

  return `${result.text}${deniedNote}${stopNote}`;
}

async function handleMcpMessage(message) {
  const { id, method, params = {} } = message;
  if (typeof method !== "string") {
    if (id !== undefined) sendMcpError(id, -32600, "Invalid JSON-RPC request.");
    return;
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (id === undefined) return;

  if (method === "initialize") {
    const requested = params.protocolVersion;
    const supported = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: supported.has(requested) ? requested : MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "copilot-acp-bridge", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: TOOL_NAME,
            description:
              "Delegate a task to the signed-in GitHub Copilot CLI in the active workspace. " +
              "Copilot can read and edit workspace files; shell and other unapproved actions are rejected.",
            inputSchema: {
              type: "object",
              properties: {
                task: {
                  type: "string",
                  minLength: 1,
                  maxLength: MAX_TASK_LENGTH,
                  description: "Self-contained task for Copilot to perform in the current workspace.",
                },
              },
              required: ["task"],
              additionalProperties: false,
            },
          },
        ],
      },
    });
    return;
  }

  if (method === "tools/call") {
    if (params.name !== TOOL_NAME) {
      send({
        jsonrpc: "2.0",
        id,
        result: textResult(`Unknown tool: ${String(params.name ?? "")}`, true),
      });
      return;
    }

    const task = params.arguments?.task;
    if (typeof task !== "string" || task.trim().length === 0 || task.length > MAX_TASK_LENGTH) {
      send({
        jsonrpc: "2.0",
        id,
        result: textResult(`task must be a non-empty string of at most ${MAX_TASK_LENGTH} characters.`, true),
      });
      return;
    }

    if (activeCall) {
      send({ jsonrpc: "2.0", id, result: textResult("A Copilot delegation is already running.", true) });
      return;
    }

    activeCall = true;
    try {
      send({ jsonrpc: "2.0", id, result: textResult(await delegateToCopilot(task)) });
    } catch (error) {
      send({ jsonrpc: "2.0", id, result: textResult(safeErrorMessage(error), true) });
    } finally {
      activeCall = false;
    }
    return;
  }

  sendMcpError(id, -32601, `Method not found: ${method}`);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    sendMcpError(null, -32700, "Parse error.");
    return;
  }
  void handleMcpMessage(message).catch((error) => {
    if (message.id !== undefined) {
      sendMcpError(message.id, -32603, safeErrorMessage(error));
    }
  });
});

function stopChildren() {
  stopCopilotAcpChildren();
}

input.on("close", () => {
  stopChildren();
  process.exit(0);
});
process.on("SIGINT", () => {
  stopChildren();
  process.exit(0);
});
process.on("SIGTERM", () => {
  stopChildren();
  process.exit(0);
});
