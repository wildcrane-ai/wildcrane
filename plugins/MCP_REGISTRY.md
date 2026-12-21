# WildCrane MCP Registry Publishing

Publishes WildCrane (`ai.wildcrane/wildcrane`) to the official MCP Registry (`registry.modelcontextprotocol.io`) using root [`server.json`](../server.json) and DNS apex authentication on `wildcrane.ai`.

## Prerequisites

- **CLI**: install `mcp-publisher` from Homebrew (`brew install mcp-publisher`) or the official [modelcontextprotocol/registry releases](https://github.com/modelcontextprotocol/registry/releases).
- **OpenSSL 3 (macOS)**: macOS system `openssl` is LibreSSL and lacks Ed25519 in `genpkey`. Use `/opt/homebrew/opt/openssl@3/bin/openssl` (from `brew install openssl@3`).

## 1. Set up DNS TXT authentication

Generate an Ed25519 key pair (keep the private key outside the repository, e.g. `~/.config/wildcrane/mcp-registry-key.pem` with `chmod 600`):

```sh
OPENSSL="/opt/homebrew/opt/openssl@3/bin/openssl" # or "openssl" on Linux
mkdir -p ~/.config/wildcrane && chmod 700 ~/.config/wildcrane
umask 077
"$OPENSSL" genpkey -algorithm Ed25519 -out ~/.config/wildcrane/mcp-registry-key.pem

PUBLIC_KEY="$("$OPENSSL" pkey -in ~/.config/wildcrane/mcp-registry-key.pem -pubout -outform DER | tail -c 32 | base64)"
echo "wildcrane.ai. IN TXT \"v=MCPv1; k=ed25519; p=${PUBLIC_KEY}\""
```

Add the TXT record on the **apex** domain `wildcrane.ai` (`@`), **not** under a selector such as `_mcp-auth.wildcrane.ai`.

Verify propagation:

```sh
dig TXT wildcrane.ai +short
node runner/scripts/mcp-registry.mjs check-dns
```

## 2. Validate, log in, and publish

```sh
# Validate server.json and all 8 plugin manifests
node runner/scripts/mcp-registry.mjs validate

# Authenticate with the Ed25519 private key (32-byte hex)
OPENSSL="/opt/homebrew/opt/openssl@3/bin/openssl"
MCP_PRIVATE_KEY="$("$OPENSSL" pkey -in ~/.config/wildcrane/mcp-registry-key.pem -noout -text | sed -n '/priv:/,/pub:/p' | sed '1d;$d' | tr -d ' :\n')" \
  mcp-publisher login dns --domain wildcrane.ai

# Publish server.json to registry.modelcontextprotocol.io
node runner/scripts/mcp-registry.mjs publish
```

## 3. Updates and key rotation

- **Version bumps**: update `version` in `server.json` together with all 8 plugin manifests before tagging `plugin-v<version>`, then re-run `node runner/scripts/mcp-registry.mjs publish`.
- **Key rotation**: publish the new `v=MCPv1;` TXT record at apex `wildcrane.ai`, verify `mcp-publisher login dns` with the new key, then remove the retired TXT record.
