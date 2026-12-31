/**
 * Canonical-event parser for `antigravity-gemini-agent`.
 *
 * Its raw log is not a vendor wire format. The language server streams nothing
 * and reports no events; the host's own tool loop decides what happened, so the
 * rows are Nimbalyst's own minimal record of a turn:
 *
 *   direction 'input',  metadata.role 'user'      -> plain prompt text
 *   direction 'output', metadata.role 'assistant' -> plain answer text
 *   direction 'output', metadata.role 'tool'      -> {"name","args","result"}
 *
 * Until this parser existed, Gemini sessions fell through to
 * `ClaudeCodeRawParser` — where the text rows happened to work via its
 * not-JSON fallbacks, but a tool row parsed as JSON, matched none of the
 * Claude SDK shapes, and produced *nothing*. Tool calls were simply absent from
 * a reloaded Gemini transcript. That was invisible while Gemini could not track
 * files; it is not acceptable now that it can.
 *
 * A tool row is self-contained: one row carries the call and its result
 * together, so this parser emits `tool_call_started` and `tool_call_completed`
 * as a pair from a single message. That differs from every streaming agent,
 * where the two arrive separately.
 *
 * The shape is deliberately unchanged from the years this provider shipped as
 * an extension, so rows written back then parse identically to ones written
 * now. The one addition is `metadata.toolUseId`; rows predating it fall back to
 * a synthetic id derived from the row, which is stable across reloads because
 * the row id is.
 *
 * Fork builds 0.84.501 to 0.84.503 ran Gemini over `agy acp` and stored each
 * raw ACP event as its own row instead (`{"type":"session/update",...}`, no
 * `metadata.role`). Those rows go to `CodexACPRawParser`, which reads that
 * shape. Read as assistant text, a session's rows merged into one message of
 * raw JSON over a megabyte long, and drawing it froze the window.
 */

import { geminiMcpResult, geminiMcpCall } from "../geminiMcpTool";
import { CodexACPRawParser } from './CodexACPRawParser';
import { parseExtensionToolRow } from './extensionToolRows';
import { parseGitCommitProposalResponse, parseQuestionResponse, parseNimbalystToolResult, parseNimbalystToolUse } from './interactivePromptRows';
import type { RawMessage } from '../TranscriptTransformer';
import type { UserMessagePayload } from '../types';
import type {
  IRawMessageParser,
  ParseContext,
  CanonicalEventDescriptor,
} from './IRawMessageParser';

/** Tool argument keys that name a file, in the Gemini toolset's spelling. */
const FILE_PATH_KEYS = ['path', 'file_path'] as const;

/** How every raw ACP event row starts; the provider wrote `type` first. */
const LEGACY_ACP_ROW_PREFIX = '{"type":"session/';

const LEGACY_ACP_ROW_TYPES = new Set([
  'session/update',
  'session/request_permission',
  'session/request_permission_preview',
]);

export class GeminiAntigravityRawParser implements IRawMessageParser {
  // Remembers tool names by call id across a session's rows, so one per parser.
  private readonly legacyAcpParser = new CodexACPRawParser();

  async parseMessage(
    msg: RawMessage,
    context: ParseContext,
  ): Promise<CanonicalEventDescriptor[]> {
    const extensionTool = parseExtensionToolRow(msg);
    if (extensionTool) return extensionTool;
    if (msg.hidden) return [];
    // Host-owned requests and answers also arrive between ACP updates.
    if (!msg.metadata?.role && (msg.source === 'mcp' || msg.source === 'nimbalyst')) {
      let record;
      try { record = JSON.parse(msg.content); } catch { /* plain chat text */ }
      if (record?.type === 'git_commit_proposal' && typeof record.proposalId === 'string') {
        return parseNimbalystToolUse({
          id: record.proposalId, name: 'developer_git_commit_proposal', input: record,
        }, msg, context);
      }
      if (record?.type === 'git_commit_proposal_response' && typeof record.proposalId === 'string') {
        return parseGitCommitProposalResponse(record, context);
      }
      if ((record?.type === 'request_user_input_response' && typeof record.promptId === 'string')
          || (record?.type === 'ask_user_question_response' && typeof record.questionId === 'string')) {
        return parseQuestionResponse(record, context);
      }
    }
    if (msg.direction === 'input') return this.parseInput(msg);
    const legacyAcp = this.parseLegacyAcpRow(msg, context);
    if (legacyAcp) return legacyAcp;
    if (!msg.metadata?.role && msg.content.includes('nimbalyst_tool_')) {
      let record: Record<string, unknown> | null = null;
      try {
        record = JSON.parse(msg.content);
      } catch {
        // An untagged historical text row can mention a tool record.
      }
      if (record?.type === 'nimbalyst_tool_use') return parseNimbalystToolUse(record, msg, context);
      if (record?.type === 'nimbalyst_tool_result') return parseNimbalystToolResult(record);
    }
    return this.parseOutput(msg, context);
  }

  /**
   * A raw ACP event row from fork builds 0.84.501 to 0.84.503, or null for any
   * other row. A row with a role is never one: an answer that happens to start
   * like an event stays assistant text. Neither is a row the host wrote; those
   * builds stamped the provider as the source of every event.
   */
  private parseLegacyAcpRow(
    msg: RawMessage,
    context: ParseContext,
  ): Promise<CanonicalEventDescriptor[]> | null {
    if (msg.metadata?.role || msg.source === 'mcp' || msg.source === 'nimbalyst') return null;
    if (!msg.content.startsWith(LEGACY_ACP_ROW_PREFIX)) return null;
    let event: {
      type?: unknown;
      update?: { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } };
    };
    try {
      event = JSON.parse(msg.content);
    } catch {
      return null;
    }
    if (typeof event?.type !== 'string' || !LEGACY_ACP_ROW_TYPES.has(event.type)) return null;

    // The ACP parser shows reasoning as answer text. Gemini streams a thought
    // before most tool calls, so keep it collapsed, as those builds drew it.
    if (event.type === 'session/update' && event.update?.sessionUpdate === 'agent_thought_chunk') {
      const block = event.update.content;
      const thinking = block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
      return Promise.resolve(
        thinking ? [{ type: 'assistant_message', text: '', thinking, createdAt: msg.createdAt }] : [],
      );
    }
    return this.legacyAcpParser.parseMessage(msg, context);
  }

  private parseInput(msg: RawMessage): CanonicalEventDescriptor[] {
    const text = String(msg.content ?? '').trim();
    const attachments = Array.isArray(msg.metadata?.attachments) && msg.metadata.attachments.length > 0
      ? (msg.metadata.attachments as UserMessagePayload['attachments'])
      : undefined;
    if (!text && !attachments) return [];
    return [{
      type: 'user_message',
      text,
      mode: (msg.metadata?.mode as 'agent' | 'planning' | undefined) ?? 'agent',
      ...(attachments ? { attachments } : {}),
      createdAt: msg.createdAt,
    }];
  }

  private async parseOutput(msg: RawMessage, context: ParseContext): Promise<CanonicalEventDescriptor[]> {
    if (msg.metadata?.role === 'tool') {
      return this.parseToolRow(msg, context);
    }

    // Assistant text is stored verbatim, not wrapped. A row whose role says
    // 'assistant' is trusted as text even if the model's answer happens to be
    // valid JSON — parsing it would turn an answer that discusses JSON into a
    // silently dropped message.
    const text = String(msg.content ?? '').trim();
    return text ? [{ type: 'assistant_message', text, createdAt: msg.createdAt }] : [];
  }

  private async parseToolRow(msg: RawMessage, context: ParseContext): Promise<CanonicalEventDescriptor[]> {
    let row: { name?: unknown; args?: unknown; result?: unknown };
    try {
      row = JSON.parse(msg.content) as typeof row;
    } catch {
      // A tool row that is not JSON is corrupt rather than textual. Emitting it
      // as an assistant message would put raw tool output in the conversation.
      return [];
    }
    const { name: toolName, args } = geminiMcpCall(
      typeof row.name === 'string' && row.name ? row.name : 'unknown',
      (row.args && typeof row.args === 'object' ? row.args : {}) as Record<string, unknown>,
    );
    // ACP reports the proxy call after MCP has already returned. When it
    // carries the MCP sidecar, join it to the host's authoritative card.
    const output = row.result as { output?: { structuredContent?: { extensionToolCallId?: unknown } } } | null;
    const extensionToolCallId = output?.output?.structuredContent?.extensionToolCallId;
    if (typeof extensionToolCallId === 'string' && extensionToolCallId.startsWith('extension-gemini-')) {
      const existing = await context.findByProviderToolCallId(extensionToolCallId);
      if (existing?.payload.extensionInteraction && existing.payload.toolName === toolName) return [];
    }
    const providerToolCallId = typeof msg.metadata?.toolUseId === 'string'
      ? msg.metadata.toolUseId
      : `gemini-tool-${msg.id}`;

    const normalized = geminiMcpResult(toolName, row.result);
    const resultText = normalized ?? (typeof row.result === 'string' ? row.result : safeStringify(row.result));
    // The tool loop reports failures as text, not as a status: an unavailable
    // tool and a failed write both come back as a JSON body carrying `isError`.
    // Anything else is a success, including an empty result.
    const isError = looksLikeErrorResult(row.result);

    return [
      {
        type: 'tool_call_started',
        toolName,
        toolDisplayName: toolName,
        arguments: args,
        targetFilePath: readTargetFilePath(args),
        providerToolCallId,
        createdAt: msg.createdAt,
      },
      {
        type: 'tool_call_completed',
        providerToolCallId,
        status: isError ? 'error' : 'completed',
        isError,
        result: resultText,
      },
    ];
  }
}

function looksLikeErrorResult(result: unknown): boolean {
  if (typeof result === 'string') return false;
  if (!result || typeof result !== 'object') return false;
  const envelope = result as { isError?: boolean; success?: boolean; output?: { isError?: boolean } };
  return envelope.isError === true || envelope.success === false || envelope.output?.isError === true;
}

function readTargetFilePath(args: Record<string, unknown>): string | null {
  for (const key of FILE_PATH_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

function safeStringify(value: unknown): string {
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}
