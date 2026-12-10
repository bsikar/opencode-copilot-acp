# OpenCode Copilot ACP

Use the signed-in GitHub Copilot CLI as an OpenCode model through the Agent
Client Protocol (ACP). The adapter streams Copilot responses and permits
workspace file edits while rejecting unapproved tool requests.

## Requirements

- OpenCode with the v2 plugin API
- GitHub Copilot CLI installed and signed in
- Node.js

## Install

Copy the client and plugin into the OpenCode configuration directory:

```sh
mkdir -p ~/.config/opencode/plugins
cp copilot-acp-client.mjs ~/.config/opencode/
cp plugins/copilot-acp-provider.ts ~/.config/opencode/plugins/
```

Set `COPILOT_CLI_PATH` in the OpenCode server environment if `copilot` is not
on its `PATH`. The provider's `npm` value is an adapter identifier intercepted
by the plugin; no npm package or API key is required.

Add this provider entry to `~/.config/opencode/opencode.json`:

```json
{
  "provider": {
    "copilot-acp": {
      "npm": "opencode-copilot-acp",
      "name": "GitHub Copilot CLI via ACP",
      "models": {
        "copilot-cli": {
          "name": "GitHub Copilot CLI (ACP)",
          "limit": {
            "context": 131072,
            "output": 16384
          }
        }
      }
    }
  }
}
```

Restart or reload OpenCode, then select `copilot-acp/copilot-cli`.

## Optional MCP bridge

`copilot-acp-bridge.mjs` exposes a `delegate_to_copilot` MCP tool for
delegation workflows. Copy it beside `copilot-acp-client.mjs`, then configure
it as a local OpenCode MCP server with Node as its command. The model adapter
does not require the MCP bridge.

## Privacy

This repository contains only the reusable adapter and bridge source. Do not
commit your personal OpenCode configuration, authentication files, local
environment files, or logs. Configure credentials and local paths on your
machine; they are not needed in this repository.
