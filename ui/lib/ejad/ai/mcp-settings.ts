// Ready-to-copy MCP client settings for the AI agents page. The token is
// always the <YOUR_TOKEN> placeholder: Ejad never puts a real token here.

export const TOKEN_PLACEHOLDER = "<YOUR_TOKEN>";

/**
 * Claude Desktop (claude_desktop_config.json): a local stdio bridge
 * (mcp-remote) to the Streamable HTTP endpoint, with the token in an env
 * variable so it is not on the command line.
 */
export function claudeDesktopConfig(mcpUrl: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        ejad: {
          command: "npx",
          args: [
            "-y",
            "mcp-remote",
            mcpUrl,
            "--transport",
            "http-only",
            "--header",
            // biome-ignore lint/suspicious/noTemplateCurlyInString: mcp-remote expands ${EJAD_AUTH} from env
            "Authorization:${EJAD_AUTH}",
          ],
          env: { EJAD_AUTH: `Bearer ${TOKEN_PLACEHOLDER}` },
        },
      },
    },
    null,
    2,
  );
}

/** Any MCP client that speaks Streamable HTTP with custom headers. */
export function genericMcpConfig(mcpUrl: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        ejad: {
          type: "http",
          url: mcpUrl,
          headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` },
        },
      },
    },
    null,
    2,
  );
}
