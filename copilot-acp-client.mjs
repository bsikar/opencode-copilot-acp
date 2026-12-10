import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { stat } from "node:fs/promises";

const ACP_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 15 * 60 * 1000;
const children = new Set();

class AcpClient {
  constructor(child, onText) {
    this.child = child;
    this.onText = onText;
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.denied = [];

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.receive(line));
    lines.on("close", () => this.failPending(new Error("Copilot ACP closed its output.")));

    child.once("error", (error) => this.failPending(error));
    child.once("exit", (code, signal) => {
      if (this.pending.size > 0) {
        this.failPending(
          new Error(`Copilot ACP exited before completing the request (${signal ?? code ?? "unknown"}).`),
        );
      }
    });
  }

  request(method, params, timeoutMs = ACP_REQUEST_TIMEOUT_MS) {
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method, params };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Copilot ACP timed out during ${method}.`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.write(message);
    });
  }

  respond(id, result) {
    this.write({ jsonrpc: "2.0", id, result });
  }

  write(message) {
    if (!this.child.stdin.destroyed) {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }
  }

  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.failPending(new Error("Copilot ACP returned invalid protocol data."));
      this.child.kill();
      return;
    }

    if (message.method === "session/update") {
      const update = message.params?.update;
      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      ) {
        this.messages.push(update.content.text);
        this.onText?.(update.content.text);
      }
      return;
    }

    if (message.method === "session/request_permission" && message.id !== undefined) {
      const toolCall = message.params?.toolCall;
      const options = message.params?.options ?? [];
      const rejectOption = options.find((option) => option.kind === "reject_once");
      this.denied.push(
        String(toolCall?.title ?? toolCall?.name ?? "an unapproved action").slice(0, 160),
      );
      this.respond(
        message.id,
        rejectOption
          ? { outcome: { outcome: "selected", optionId: rejectOption.optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? "Copilot ACP request failed."));
      } else {
        pending.resolve(message.result ?? {});
      }
    }
  }

  failPending(error) {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}

export async function runCopilotAcp({
  cwd,
  prompt,
  copilotPath = process.env.COPILOT_CLI_PATH || "copilot",
  allowWrite = true,
  promptTimeoutMs = DEFAULT_PROMPT_TIMEOUT_MS,
  clientName = "opencode-copilot",
  onText,
  signal,
}) {
  if (signal?.aborted) {
    throw new Error("Copilot ACP request was cancelled.");
  }

  const directory = await stat(cwd);
  if (!directory.isDirectory()) {
    throw new Error("OpenCode's workspace directory is not available.");
  }

  const args = ["--acp"];
  if (allowWrite) args.push("--allow-tool=write");

  const child = spawn(copilotPath, args, {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));

  const client = new AcpClient(child, onText);
  let sessionId;
  let abortTimer;
  const abort = () => {
    child.kill();
    abortTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
    child.once("exit", () => clearTimeout(abortTimer));
  };
  signal?.addEventListener("abort", abort, { once: true });

  try {
    const initialized = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        _meta: { "github.com/copilot": { interactive: false } },
      },
      clientInfo: { name: clientName, version: "1.0.0" },
    });

    if (initialized.protocolVersion !== 1) {
      throw new Error("Copilot ACP returned an unsupported protocol version.");
    }

    const session = await client.request("session/new", {
      cwd,
      mcpServers: [],
    });
    sessionId = session.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error("Copilot ACP did not create a session.");
    }

    const result = await client.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      },
      promptTimeoutMs,
    );

    return {
      text: client.messages.join("").trim() || "Copilot completed without a text response.",
      denied: client.denied,
      stopReason: result.stopReason,
      sessionId,
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(abortTimer);
    const killTimer = setTimeout(() => child.kill(), 1000);
    child.once("exit", () => clearTimeout(killTimer));
    if (child.exitCode !== null) {
      clearTimeout(killTimer);
      children.delete(child);
    } else {
      child.stdin.end();
    }
  }
}

export function stopCopilotAcpChildren() {
  for (const child of children) child.kill();
}

process.once("exit", stopCopilotAcpChildren);
