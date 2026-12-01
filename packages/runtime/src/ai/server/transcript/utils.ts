/**
 * Shared utilities for the canonical transcript system.
 */

/**
 * Parse an MCP tool name in the format `mcp__<server>__<tool>`.
 * Returns the server and tool parts, or null if the name is not an MCP tool.
 */
export function parseMcpToolName(toolName: string): { server: string; tool: string } | null {
  if (!toolName.includes('__')) return null;
  const parts = toolName.split('__').filter(Boolean);
  if (parts.length < 3 || parts[0] !== 'mcp') return null;
  const tool = parts[parts.length - 1];
  const server = parts.slice(1, -1).join('__');
  return { server, tool };
}

/**
 * agy (`agy acp`) titles MCP tool calls `Run mcp_<server>_<tool>` with ACP
 * kind `other`, e.g. `Run mcp_nimbalyst_PromptForUserInput`. Returns the
 * `mcp__<server>__<tool>` name the widget registry and the interactive-prompt
 * checks expect, or null when the title is not in that form. Nimbalyst's
 * server names use dashes, never underscores, so the server ends at the first
 * underscore; tool names keep theirs (`developer_git_commit_proposal`).
 */
export function parseAgyMcpToolTitle(title: string): string | null {
  const match = /^(?:Run\s+)?mcp_([A-Za-z0-9-]+)_([A-Za-z0-9_.-]+)$/.exec(title.trim());
  return match ? `mcp__${match[1]}__${match[2]}` : null;
}
