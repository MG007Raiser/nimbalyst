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

import { isQuestionTool, partitionUnansweredQuestions } from '../../interactivePromptTools';
import { GeminiAntigravityRawParser } from '../parsers/GeminiAntigravityRawParser';
import { selectRawParser } from '../processDescriptor';
import { projectRawMessagesToViewMessages } from '../projectRawMessages';
import type { RawMessage } from '../TranscriptTransformer';
import type { ParseContext } from '../parsers/IRawMessageParser';

const CONTEXT: ParseContext = {
  sessionId: 's1',
  hasToolCall: () => false,
  hasSubagent: () => false,
  findByProviderToolCallId: async () => null,
  findActiveToolCallByRawProviderId: async () => null,
};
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

  describe('ACP rows from agy acp', () => {
    it('emits agent_thought_chunk as collapsed thinking (empty text, populated thinking)', async () => {
      const p = new GeminiAntigravityRawParser();
      const out = await p.parseMessage(
        raw({
          content: JSON.stringify({
            type: 'session/update',
            sessionId: 'acp-1',
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Checking search results...' },
            },
          }),
        }),
        CONTEXT,
      );

      expect(out).toEqual([
        {
          type: 'assistant_message',
          text: '',
          thinking: 'Checking search results...',
          createdAt: AT,
        },
      ]);
    });

    it('coalesces consecutive agent_thought_chunk rows into a single collapsed thinking block', async () => {
      const view = await projectRawMessagesToViewMessages(
        [
          raw({
            id: 1,
            direction: 'input',
            content: 'Search the web',
          }),
          raw({
            id: 2,
            content: JSON.stringify({
              type: 'session/update',
              sessionId: 'acp-1',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Part 1. ' },
              },
            }),
          }),
          raw({
            id: 3,
            content: JSON.stringify({
              type: 'session/update',
              sessionId: 'acp-1',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Part 2.' },
              },
            }),
          }),
          raw({
            id: 4,
            content: JSON.stringify({
              type: 'session/update',
              sessionId: 'acp-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Final answer.' },
              },
            }),
          }),
        ],
        'antigravity-gemini-agent',
      );

      const thinking = view.filter((m) => m.type === 'assistant_message' && m.thinking);
      expect(thinking).toHaveLength(1);
      expect(thinking[0].thinking).toBe('Part 1. Part 2.');

      const replies = view.filter((m) => m.type === 'assistant_message' && m.text);
      expect(replies).toHaveLength(1);
      expect(replies[0].text).toBe('Final answer.');
    });

    it('maps search_web ACP tool calls to WebSearch', async () => {
      const p = new GeminiAntigravityRawParser();
      const out = await p.parseMessage(
        raw({
          content: JSON.stringify({
            type: 'session/update',
            sessionId: 'acp-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call_1',
              name: 'search_web',
              kind: 'search',
              title: '"node lts" on Web',
              rawInput: { query: 'node lts' },
            },
          }),
        }),
        CONTEXT,
      );

      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        type: 'tool_call_started',
        toolName: 'WebSearch',
        providerToolCallId: 'call_1',
      });
    });

    it('maps agy MCP titles to mcp__ names so question widgets render', async () => {
      // agy titles Nimbalyst MCP calls `Run mcp_<server>_<tool>` with kind
      // `other`. Kept as the raw title, PromptForUserInput rendered as a plain
      // tool row and the user had no way to answer the waiting question.
      const p = new GeminiAntigravityRawParser();
      const call = (toolCallId: string, title: string) => p.parseMessage(
        raw({
          content: JSON.stringify({
            type: 'session/update',
            sessionId: 'acp-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId,
              kind: 'other',
              status: 'in_progress',
              title,
              rawInput: { title: 'Confirm', fields: [{ id: 'a', type: 'confirm', label: 'Go?' }] },
            },
          }),
        }),
        CONTEXT,
      );

      const question = await call('call_q', 'Run mcp_nimbalyst_PromptForUserInput');
      expect(question[0]).toMatchObject({
        type: 'tool_call_started',
        toolName: 'mcp__nimbalyst__PromptForUserInput',
        providerToolCallId: 'call_q',
      });
      expect(isQuestionTool((question[0] as { toolName: string }).toolName)).toBe(true);

      const commit = await call('call_c', 'Run mcp_nimbalyst_developer_git_commit_proposal');
      expect(commit[0]).toMatchObject({ toolName: 'mcp__nimbalyst__developer_git_commit_proposal' });

      const host = await call('call_h', 'Run mcp_nimbalyst-host_send_prompt');
      expect(host[0]).toMatchObject({ toolName: 'mcp__nimbalyst-host__send_prompt' });

      // agy's own tools keep their title.
      const internal = await call('call_i', 'Run update_steps');
      expect(internal[0]).toMatchObject({ toolName: 'Run update_steps' });
    });
  });

  describe('a question agy stops waiting for', () => {
    // The row sequence agy 1.5 writes for one PromptForUserInput call it gives
    // up on. agy ends every MCP tool call after 3 minutes; the question itself
    // is still open on the host.
    const CARD_ID = 'call_12369502413933324518';
    const FORM = { title: 'Pick a target', fields: [{ id: 'go', type: 'confirm', label: 'Go?' }] };
    const AGY_TIMEOUT = 'MCP tool call to server "nimbalyst" timed out after 3m0s: context deadline exceeded';
    const toolCall = {
      kind: 'other',
      rawInput: FORM,
      title: 'Run mcp_nimbalyst_PromptForUserInput',
      toolCallId: CARD_ID,
    };
    const update = (id: number, body: Record<string, unknown>) => raw({
      id,
      content: JSON.stringify({ type: 'session/update', sessionId: 'acp-1', update: body }),
    });
    const abandonedQuestion = [
      raw({ id: 1, direction: 'input', content: 'Audit the two folders' }),
      update(2, { ...toolCall, status: 'in_progress', sessionUpdate: 'tool_call' }),
      update(3, { ...toolCall, status: 'pending', sessionUpdate: 'tool_call_update' }),
      raw({
        id: 4,
        content: JSON.stringify({
          type: 'session/request_permission',
          sessionId: 'acp-1',
          request: {
            sessionId: 'acp-1',
            options: [
              { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
              { kind: 'reject_once', name: 'Deny', optionId: 'deny' },
            ],
            toolCall: { ...toolCall, status: 'pending' },
          },
        }),
      }),
      update(5, { ...toolCall, status: 'in_progress', sessionUpdate: 'tool_call_update' }),
      update(6, {
        ...toolCall,
        status: 'failed',
        sessionUpdate: 'tool_call_update',
        rawOutput: AGY_TIMEOUT,
        content: [{ type: 'content', content: { type: 'text', text: AGY_TIMEOUT } }],
      }),
    ];
    const questionCards = (view: Awaited<ReturnType<typeof projectRawMessagesToViewMessages>>) =>
      view.filter((m) => m.toolCall?.providerToolCallId === CARD_ID);

    it('leaves the question open for the user to answer', async () => {
      // The widgets read pending vs finished off `result` and `isError`. Shown
      // as agy reports it, the card rendered as blocked with nothing to click.
      const view = await projectRawMessagesToViewMessages(abandonedQuestion, 'antigravity-gemini-agent');
      const cards = questionCards(view);
      expect(cards).toHaveLength(1);
      expect(cards[0].toolCall).toMatchObject({
        toolName: 'mcp__nimbalyst__PromptForUserInput',
        arguments: FORM,
        status: 'running',
        isError: false,
      });
      expect(cards[0].toolCall?.result).toBeUndefined();
      expect(partitionUnansweredQuestions(view).open.map((q) => q.id)).toEqual([CARD_ID]);
    });

    it('leaves a multiple-choice question open too', async () => {
      const ask = {
        ...toolCall,
        title: 'Run mcp_nimbalyst_AskUserQuestion',
        rawInput: { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] },
      };
      const view = await projectRawMessagesToViewMessages(
        [
          update(1, { ...ask, status: 'in_progress', sessionUpdate: 'tool_call' }),
          update(2, { ...ask, status: 'failed', sessionUpdate: 'tool_call_update', rawOutput: AGY_TIMEOUT }),
        ],
        'antigravity-gemini-agent',
      );
      expect(questionCards(view)[0].toolCall).toMatchObject({ status: 'running', isError: false });
      expect(questionCards(view)[0].toolCall?.result).toBeUndefined();
    });

    it('keeps the same error on another provider, where no question is waiting behind it', async () => {
      // Only agy reports an abandoned question this way. The same rows through
      // the Codex ACP provider must stay an error.
      const cards = questionCards(
        await projectRawMessagesToViewMessages(abandonedQuestion, 'openai-codex-acp'),
      );
      expect(cards).toHaveLength(1);
      expect(cards[0].toolCall).toMatchObject({ isError: true, result: AGY_TIMEOUT });
    });

    it('still shows the timeout on a tool that asks the user nothing', async () => {
      const screenshot = { ...toolCall, title: 'Run mcp_nimbalyst_capture_editor_screenshot', rawInput: {} };
      const view = await projectRawMessagesToViewMessages(
        [
          update(1, { ...screenshot, status: 'in_progress', sessionUpdate: 'tool_call' }),
          update(2, { ...screenshot, status: 'failed', sessionUpdate: 'tool_call_update', rawOutput: AGY_TIMEOUT }),
        ],
        'antigravity-gemini-agent',
      );
      expect(questionCards(view)[0].toolCall).toMatchObject({ isError: true, result: AGY_TIMEOUT });
    });

    it('completes the card from the answer the user gives afterwards', async () => {
      // With no waiter left, the answer is persisted as a response row plus a
      // terminal tool_result keyed by the card (#1647). Neither may show up as
      // assistant text, and the answer must replace the timeout on the card.
      const answers = { go: { type: 'confirm', value: true } };
      const view = await projectRawMessagesToViewMessages(
        [
          ...abandonedQuestion,
          raw({
            id: 7,
            source: 'nimbalyst',
            content: JSON.stringify({
              type: 'request_user_input_response',
              promptId: CARD_ID,
              answers,
              cancelled: false,
              respondedAt: 1,
              respondedBy: 'desktop',
            }),
          }),
          raw({
            id: 8,
            source: 'claude-code',
            content: JSON.stringify({
              type: 'nimbalyst_tool_result',
              tool_use_id: CARD_ID,
              result: JSON.stringify({ answers, cancelled: false, respondedBy: 'desktop', respondedAt: 1 }),
              is_error: false,
            }),
          }),
        ],
        'antigravity-gemini-agent',
      );

      expect(view.filter((m) => m.type === 'assistant_message' && m.text)).toEqual([]);
      const cards = questionCards(view);
      expect(cards).toHaveLength(1);
      expect(cards[0].toolCall?.isError).toBe(false);
      expect(JSON.parse(String(cards[0].toolCall?.result))).toMatchObject({ answers, cancelled: false });
    });

    it('hides a multiple-choice answer row and keeps prose the model wrote as JSON', async () => {
      const prose = JSON.stringify({ type: 'note', text: 'kept verbatim' });
      const view = await projectRawMessagesToViewMessages(
        [
          raw({
            id: 1,
            source: 'claude-code',
            content: JSON.stringify({ type: 'ask_user_question_response', questionId: CARD_ID, answers: { Q: 'A' }, cancelled: false }),
          }),
          raw({ id: 2, content: prose, metadata: { role: 'assistant' } }),
        ],
        'antigravity-gemini-agent',
      );
      expect(view.filter((m) => m.type === 'assistant_message').map((m) => m.text)).toEqual([prose]);
    });

    it('does not print an answer row as assistant text when the waiter took it', async () => {
      // Answered in time: the response row is written beside agy's own result.
      const answers = { go: { type: 'confirm', value: true } };
      const view = await projectRawMessagesToViewMessages(
        [
          ...abandonedQuestion.slice(0, 5),
          raw({
            id: 6,
            source: 'nimbalyst',
            content: JSON.stringify({
              type: 'request_user_input_response',
              promptId: CARD_ID,
              answers,
              cancelled: false,
            }),
          }),
          update(7, {
            ...toolCall,
            status: 'completed',
            sessionUpdate: 'tool_call_update',
            rawOutput: JSON.stringify({ answers, respondedBy: 'desktop', respondedAt: 1 }),
          }),
        ],
        'antigravity-gemini-agent',
      );

      expect(view.filter((m) => m.type === 'assistant_message' && m.text)).toEqual([]);
      expect(JSON.parse(String(questionCards(view)[0].toolCall?.result))).toMatchObject({ answers });
    });
  });
});
