# Best Neoclouds GPU prices: MCP server source

The source of the public MCP server at `https://bestneoclouds.com/mcp`, published so anyone can check what it does.

- One file, no dependencies: [`mcp.mjs`](mcp.mjs), a Netlify Function.
- Read-only and stateless. It reads the public data files on bestneoclouds.com (`/data/gpu-prices.json`, `/data/providers.json`) and answers MCP tool calls about them. It stores nothing and needs no keys.
- Transport: MCP Streamable HTTP (JSON-RPC 2.0 over POST, JSON responses, no sessions).
- Registry name: `com.bestneoclouds/gpu-prices`. Docs and setup: https://bestneoclouds.com/mcp-server/

This copy is updated each week with the data. The data is CC BY 4.0 (see the repository README).
