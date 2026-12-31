// @vitest-environment node
/**
 * Covers the Gemini transcript parser, including the rows written while the
 * provider shipped as an extension.
 *
 * The continuity case is the point of this file. Moving Gemini in-tree changes
 * the `source` stamped on new rows (`gemini-antigravity/antigravity-server` ->
 * `antigravity-gemini-agent`) but must NOT change how an existing session's
 * rows are read — the provider id on the session row is unchanged, the content
 * shape is unchanged, and a user's old Gemini conversations have to keep
 * rendering. A regression here blanks history silently rather than failing.
 */
import { describe, expect, it } from 'vitest';

import { GeminiAntigravityRawParser } from '../parsers/GeminiAntigravityRawParser';
import { selectRawParser } from '../processDescriptor';
import { projectRawMessagesToViewMessages } from '../projectRawMessages';
import type { RawMessage } from '../TranscriptTransformer';
import type { ParseContext } from '../parsers/IRawMessageParser';

const CONTEXT = {} as ParseContext;
const AT = new Date('2026-08-26T12:00:00.000Z');

function raw(overrides: Partial<RawMessage>): RawMessage {
  return {
    id: 1,
    sessionId: 's1',
    source: 'antigravity-gemini-agent',
    direction: 'output',
    content: '',
    createdAt: AT,
    ...overrides,
  };
}

describe('selectRawParser', () => {
  it('routes antigravity-gemini-agent to its own parser', () => {
    // Before this, Gemini fell through to the claude-code default, where a tool
    // row parsed as JSON, matched no Claude shape, and vanished.
    expect(selectRawParser('antigravity-gemini-agent')).toBe('gemini-antigravity');
  });
});

describe('GeminiAntigravityRawParser', () => {
  const parser = new GeminiAntigravityRawParser();

  it('reads a prompt row as a user message', async () => {
    const out = await parser.parseMessage(
      raw({ direction: 'input', content: 'respond with: hi', metadata: { role: 'user' } }),
      CONTEXT,
    );
    expect(out).toEqual([
      { type: 'user_message', text: 'respond with: hi', mode: 'agent', createdAt: AT },
    ]);
  });

  it('preserves image attachments from input row metadata on the user message', async () => {
    const attachments = [
      {
        id: 'att-1',
        type: 'image' as const,
        filename: 'pasted-image-2026-12-07T21-41-20.png',
        filepath: '/tmp/pasted-image-2026-12-07T21-41-20.png',
        mimeType: 'image/png',
        size: 12345,
        addedAt: 1796679680549,
      },
    ];
    const out = await parser.parseMessage(
      raw({
        direction: 'input',
        content: 'Look at @pasted-image-2026-12-07T21-41-20.png',
        metadata: { role: 'user', mode: 'planning', attachments },
      }),
      CONTEXT,
    );
    expect(out).toEqual([
      {
        type: 'user_message',
        text: 'Look at @pasted-image-2026-12-07T21-41-20.png',
        mode: 'planning',
        attachments,
        createdAt: AT,
      },
    ]);
  });

  it('emits an attachment-only user message when input content is blank', async () => {
    const attachments = [
      {
        id: 'att-2',
        type: 'image' as const,
        filename: 'screenshot.png',
        filepath: '/tmp/screenshot.png',
        mimeType: 'image/png',
        size: 4096,
        addedAt: 1796679680549,
      },
    ];
    const out = await parser.parseMessage(
      raw({
        direction: 'input',
        content: '   ',
        metadata: { role: 'user', attachments },
      }),
      CONTEXT,
    );
    expect(out).toEqual([
      {
        type: 'user_message',
        text: '',
        mode: 'agent',
        attachments,
        createdAt: AT,
      },
    ]);
  });

  it('reads an answer row as an assistant message', async () => {
    const out = await parser.parseMessage(
      raw({ content: 'Here is the answer.', metadata: { role: 'assistant' } }),
      CONTEXT,
    );
    expect(out).toEqual([
      { type: 'assistant_message', text: 'Here is the answer.', createdAt: AT },
    ]);
  });

  it('keeps an answer that happens to be valid JSON as prose', async () => {
    // An answer discussing a JSON payload must not be parsed as a tool row and
    // dropped. The role, not the content shape, decides.
    const out = await parser.parseMessage(
      raw({ content: '{"result": "the config uses this shape"}', metadata: { role: 'assistant' } }),
      CONTEXT,
    );
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('assistant_message');
  });

  it('restores a permission widget and its decision while preserving quoted assistant JSON', async () => {
    const context = { hasToolCall: () => false, findByProviderToolCallId: async () => null } as unknown as ParseContext;
    const content = JSON.stringify({ type: 'nimbalyst_tool_use', id: 'approval', name: 'ToolPermission', input: { toolName: 'Bash' } });
    const result = JSON.stringify({ type: 'nimbalyst_tool_result', tool_use_id: 'approval', result: 'denied' });
    expect(await parser.parseMessage(raw({ content }), context)).toMatchObject([
      { type: 'tool_call_started', providerToolCallId: 'approval', toolName: 'ToolPermission' },
    ]);
    expect(await parser.parseMessage(raw({ content: result }), context)).toMatchObject([
      { type: 'tool_call_completed', providerToolCallId: 'approval', result: 'denied' },
    ]);
    expect(await parser.parseMessage(raw({ content, metadata: { role: 'assistant' } }), context)).toMatchObject([
      { type: 'assistant_message', text: content },
    ]);
  });

  it.each([
    ['mcp__nimbalyst__update_session_meta', { before: { tags: [] }, after: { tags: ['test'] }, summary: 'Added test' }],
    ['Run mcp_nimbalyst-trackers_tracker_list', { structured: { items: [] }, summary: 'No items' }],
    ['mcp__nimbalyst-host__list_spawned_sessions', { sessions: [{ id: 'child' }] }],
  ] as const)('projects the MCP payload from a saved Gemini ACP result for %s', async (name, payload) => {
    const text = JSON.stringify(payload);
    const result = { success: true, status: 'completed', output: text, result: [text] };
    const events = await parser.parseMessage(raw({
      metadata: { role: 'tool' }, content: JSON.stringify({ name, args: {}, result }),
    }), CONTEXT);
    expect(events[0]).toMatchObject({ toolName: name.startsWith('Run ') ? 'mcp__nimbalyst-trackers__tracker_list' : name });
    expect(events[1]).toMatchObject({ result: text, isError: false });
  });

  it('restores the selected extension identity and arguments from a saved proxy call', async () => {
    const name = 'mcp__nimbalyst-developer__developer_git_log';
    const args = { limit: 4 };
    const events = await parser.parseMessage(raw({
      metadata: { role: 'tool' }, content: JSON.stringify({
        name: 'Run mcp_nimbalyst_call_tool', args: { name, arguments_json: JSON.stringify(args) },
        result: { success: true, status: 'completed', output: 'history' },
      }),
    }), CONTEXT);
    expect(events[0]).toMatchObject({ toolName: name, arguments: args });
    expect(events[1]).toMatchObject({ isError: false, result: 'history' });
  });

  it('retains screenshot image blocks and explicit ACP errors', async () => {
    const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    const name = 'mcp__nimbalyst__capture_editor_screenshot';
    const parse = (result: unknown) => parser.parseMessage(raw({
      metadata: { role: 'tool' }, content: JSON.stringify({ name, result }),
    }), CONTEXT);
    expect((await parse({ success: true, status: 'completed', result: [image] }))[1]).toMatchObject({
      isError: false, result: JSON.stringify({ content: [image] }),
    });
    expect((await parse({ success: false, error: 'Window closed' }))[1]).toMatchObject({
      isError: true, result: 'Window closed',
    });
  });

  it('matches a host-owned commit proposal and its outcome by the generated proposal ID', async () => {
    const context = { hasToolCall: () => false, findByProviderToolCallId: async () => null } as unknown as ParseContext;
    const proposal = { type: 'git_commit_proposal', proposalId: 'host-id', filesToStage: ['guide.md'], autoApproved: false };
    expect(await parser.parseMessage(raw({ source: 'mcp', content: JSON.stringify(proposal) }), context)).toMatchObject([
      { type: 'tool_call_started', toolName: 'developer_git_commit_proposal', providerToolCallId: 'host-id', arguments: { filesToStage: ['guide.md'] } },
    ]);
    const response = { type: 'git_commit_proposal_response', proposalId: 'host-id', action: 'committed', commitHash: 'abc' };
    expect(await parser.parseMessage(raw({ source: 'nimbalyst', content: JSON.stringify(response) }), context)).toMatchObject([
      { type: 'tool_call_completed', providerToolCallId: 'host-id', status: 'completed', result: JSON.stringify({ action: 'committed', commitHash: 'abc' }) },
    ]);
  });

  it('expands a tool row into a started/completed pair with the file it targeted', async () => {
    const out = await parser.parseMessage(
      raw({
        content: JSON.stringify({
          name: 'write_file',
          args: { path: 'src/a.ts', content: 'x' },
          result: 'Wrote src/a.ts (1 bytes, 1 line(s)).',
        }),
        metadata: { role: 'tool', toolUseId: 'agy-123-0' },
      }),
      CONTEXT,
    );

    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      type: 'tool_call_started',
      toolName: 'write_file',
      targetFilePath: 'src/a.ts',
      providerToolCallId: 'agy-123-0',
    });
    expect(out[1]).toMatchObject({
      type: 'tool_call_completed',
      providerToolCallId: 'agy-123-0',
      status: 'completed',
      isError: false,
    });
  });

  it('marks a failed tool call as an error', async () => {
    const out = await parser.parseMessage(
      raw({
        content: JSON.stringify({
          name: 'run_command',
          args: { command: 'false' },
          result: { isError: true, error: 'Tool "run_command" is not available in this session.' },
        }),
        metadata: { role: 'tool', toolUseId: 'agy-123-1' },
      }),
      CONTEXT,
    );
    expect(out[1]).toMatchObject({ type: 'tool_call_completed', status: 'error', isError: true });
  });

  describe('rows written while Gemini was an extension', () => {
    // Verbatim shape from an existing session row: the source names the
    // extension's backend module, and there is no toolUseId in the metadata.
    const LEGACY_SOURCE = 'gemini-antigravity/antigravity-server';

    it('still reads a legacy prompt row', async () => {
      const out = await parser.parseMessage(
        raw({
          source: LEGACY_SOURCE,
          direction: 'input',
          content: 'respond with: hi',
          metadata: {
            role: 'user',
            timestamp: 1784728188693,
            model: 'gemini-3.5-flash-extra-low',
            documentContext: { mode: 'agent' },
          },
        }),
        CONTEXT,
      );
      expect(out).toEqual([
        { type: 'user_message', text: 'respond with: hi', mode: 'agent', createdAt: AT },
      ]);
    });

    it('gives a legacy tool row a stable synthetic id derived from the row', async () => {
      const legacy = raw({
        id: 4242,
        source: LEGACY_SOURCE,
        content: JSON.stringify({ name: 'read_file', args: { path: 'a.ts' }, result: 'contents' }),
        metadata: { role: 'tool', timestamp: 1784728188693 },
      });

      const first = await parser.parseMessage(legacy, CONTEXT);
      const second = await parser.parseMessage(legacy, CONTEXT);

      // Derived from the row id, so re-parsing the same session does not mint a
      // second, duplicate tool card.
      expect(first[0]).toMatchObject({ providerToolCallId: 'gemini-tool-4242' });
      expect(second[0]).toMatchObject({ providerToolCallId: 'gemini-tool-4242' });
    });
  });

  it('drops a corrupt tool row rather than showing it as conversation', async () => {
    const out = await parser.parseMessage(
      raw({ content: 'not json at all', metadata: { role: 'tool' } }),
      CONTEXT,
    );
    expect(out).toEqual([]);
  });
});

/**
 * Fork builds 0.84.501 to 0.84.503 ran Gemini over `agy acp` and stored every
 * ACP event as its own row, with no `metadata.role`. Read as assistant text,
 * a whole session came out as one message of raw JSON (1.68 MB in the session
 * that froze its window on open). These rows are shaped like the real ones.
 */
describe('rows stored as raw ACP events by fork builds 0.84.501 to 0.84.503', () => {
  const ACP_SESSION = '2d0c2f8a-5594-4c7a-8998-736fddf7f4fb';
  let nextId = 100;
  const acpRow = (update: Record<string, unknown>): RawMessage =>
    raw({
      id: nextId++,
      content: JSON.stringify({ type: 'session/update', sessionId: ACP_SESSION, update }),
      metadata: { eventType: 'session/update', geminiAcpProvider: true },
    });
  const chunk = (text: string) =>
    acpRow({ content: { text, type: 'text' }, messageId: 'step-1', sessionUpdate: 'agent_message_chunk' });

  const session = (): RawMessage[] => [
    raw({ id: nextId++, direction: 'input', content: 'build the engine', metadata: { mode: 'agent' } }),
    acpRow({ content: { text: 'Checking the index before editing.', type: 'text' }, messageId: 'step-1', sessionUpdate: 'agent_thought_chunk' }),
    acpRow({
      kind: 'read',
      locations: [{ path: 'H:\\work\\index.md' }],
      rawInput: { Path: 'H:\\work\\index.md' },
      status: 'in_progress',
      title: 'File H:/work/index.md',
      toolCallId: 'call_1',
      sessionUpdate: 'tool_call',
    }),
    acpRow({ status: 'completed', toolCallId: 'call_1', rawOutput: 'index contents', sessionUpdate: 'tool_call_update' }),
    acpRow({ size: 1048576, used: 19057, sessionUpdate: 'usage_update' }),
    chunk('The engine is '),
    chunk('built.'),
  ];

  it('shows the answer as prose and the tool call as a tool card, never the stored JSON', async () => {
    const messages = await projectRawMessagesToViewMessages(session(), 'antigravity-gemini-agent');

    const shown = messages.map((m) => m.text ?? '').join('\n');
    expect(shown).toContain('The engine is built.');
    expect(shown).not.toContain('session/update');
    expect(shown).not.toContain(ACP_SESSION);
    // The call and its update are one card, finished, holding the tool's output.
    const cards = messages.filter((m) => m.type === 'tool_call');
    expect(cards).toHaveLength(1);
    expect(cards[0].toolCall).toMatchObject({
      status: 'completed',
      providerToolCallId: 'call_1',
      result: 'index contents',
    });
  });

  it('keeps the model\'s reasoning out of the visible answer', async () => {
    const messages = await projectRawMessagesToViewMessages(session(), 'antigravity-gemini-agent');

    const shown = messages.map((m) => m.text ?? '').join('\n');
    expect(shown).not.toContain('Checking the index before editing.');
    expect(JSON.stringify(messages)).toContain('Checking the index before editing.');
  });

  it('shows an answer that is itself a complete ACP event when the row says it is assistant text', async () => {
    // Valid JSON on purpose: only the role keeps this from being read as an event.
    const text = JSON.stringify({
      type: 'session/update',
      sessionId: ACP_SESSION,
      update: { content: { text: 'quoted, not said', type: 'text' }, sessionUpdate: 'agent_message_chunk' },
    });
    const out = await new GeminiAntigravityRawParser().parseMessage(
      raw({ content: text, metadata: { role: 'assistant' } }),
      CONTEXT,
    );
    expect(out).toEqual([{ type: 'assistant_message', text, createdAt: AT }]);
  });

  describe('an event kind this parser does not know', () => {
    const unknown = JSON.stringify({
      type: 'session/update',
      sessionId: ACP_SESSION,
      update: { sessionUpdate: 'future_kind' },
    });

    it('is skipped when the Gemini provider stored it', async () => {
      const out = await new GeminiAntigravityRawParser().parseMessage(raw({ content: unknown }), CONTEXT);
      expect(out).toEqual([]);
    });

    it.each(['mcp', 'nimbalyst'])('is still shown as written when the host (%s) stored it', async (source) => {
      const out = await new GeminiAntigravityRawParser().parseMessage(raw({ source, content: unknown }), CONTEXT);
      expect(out).toEqual([{ type: 'assistant_message', text: unknown, createdAt: AT }]);
    });
  });
});
