// @vitest-environment node
/**
 * Session 723ddabd: the user answered an older, still-open Claude Code card
 * while a newer question was live. The answer had no waiter on its own channel,
 * so it went down the session fallback and settled the live question (a
 * different one); resubmitting then auto-resumed mid-turn and aborted it.
 * An answer belongs to its own card: with no live waiter for that card it
 * becomes the card's terminal result, and it never resumes over a live prompt.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require('node:events') as typeof import('node:events');
  return {
    ipcMain: new EventEmitter(),
    rows: [] as Array<{ sessionId: string; toolUseId: string; result: any }>,
    reservations: new Map<string, unknown>(),
    handlers: new Map<string, (...args: any[]) => any>(),
    provider: 'claude-code',
    providerInstance: undefined as undefined | { rejectAskUserQuestion: (...a: unknown[]) => void; abort: () => void },
    queued: new Map<string, { id: string; sessionId: string; prompt: string; documentContext?: unknown }>(),
    runningTurns: new Set<string>(),
    /** What the queue held each time a drive was requested. */
    drives: [] as Array<{ sessionId: string; workspacePath: string; queued: number }>,
  };
});

vi.mock('electron', () => ({ ipcMain: h.ipcMain }));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../mcp/tools/interactivePromptTranscript', () => ({
  persistInteractivePromptToolResult: vi.fn(async (a: { sessionId: string; toolUseId: string; result: any }) => { h.rows.push(a); }),
}));
vi.mock('../pendingPromptPersistence', () => ({ setSessionPendingPrompt: vi.fn(async () => {}) }));
vi.mock('../../../utils/privateSettingsStore', () => ({
  default: class {
    get(key: string) { return h.reservations.get(key); }
    set(key: string, value: unknown) { h.reservations.set(key, value); }
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: vi.fn(async () => undefined) },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => ({ provider: h.provider, workspacePath: '/ws' })) },
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({ ProviderFactory: { getProvider: () => h.providerInstance }, isAskUserQuestionProvider: () => false }));
vi.mock('../../../utils/ipcRegistry', () => ({ safeHandle: (channel: string, fn: (...args: any[]) => any) => h.handlers.set(channel, fn) }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('../CommitProposalExecution', () => ({ cancelCommitProposalOnce: vi.fn(), acceptsCommitProposalResponse: vi.fn() }));
vi.mock('../../SessionCommitService', () => ({ SessionCommitService: {} }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({ TranscriptMigrationRepository: { hasService: () => false } }));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));
vi.mock('../../../mcp/tools/codexToolCallResolver', () => ({
  resolveRequestUserInputPromptTargets: (id: string) => ({ promptId: id, waiterPromptIds: [id] }),
}));
vi.mock('../gitCommitProposalPromptUtils', () => ({ getGitCommitProposalResponseChannel: vi.fn(), resolveGitCommitProposalPromptId: vi.fn() }));
vi.mock('../codexQuestionDelivery', () => ({ deliverCodexQuestionAnswer: vi.fn(), configureCodexQuestionDelivery: vi.fn() }));
vi.mock('../../SyncManager', () => ({ getSyncProvider: () => null }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ isSessionActive: (id: string) => h.runningTurns.has(id) }),
}));
vi.mock('../../RepositoryManager', () => ({
  getQueuedPromptsStore: () => ({
    get: async (id: string) => h.queued.get(id) ?? null,
    create: async (row: { id: string; sessionId: string; prompt: string }) => { h.queued.set(row.id, row); return row; },
  }),
}));

import { registerSessionPromptResponseHandler } from '../../../ipc/sessionPromptResponseHandler';
import { registerAskUserQuestionAnswerHandler } from '../ipc/registerAskUserQuestionAnswerHandler';
import { configureRequestUserInputResume } from '../requestUserInputOrphanedAnswer';
import { registerInteractivePromptHandlers } from '../ipc/registerInteractivePromptHandlers';
import { clearLiveInteractivePrompt, noteLiveInteractivePrompt } from '../../../mcp/tools/interactivePromptLiveness';
import { openPrompt } from '../openPromptRegistry';
import { setSessionPendingPrompt } from '../pendingPromptPersistence';

let n = 0;
let sid = '';

beforeEach(() => {
  sid = `routing-${++n}`;
  h.rows.length = 0;
  h.queued.clear();
  h.runningTurns.clear();
  h.drives.length = 0;
  h.provider = 'claude-code';
  h.providerInstance = undefined;
  h.ipcMain.removeAllListeners();
  vi.clearAllMocks();
});

const respondToForm = (promptId: string) => {
  registerSessionPromptResponseHandler();
  return h.handlers.get('messages:respond-to-prompt')!({ sender: { send: vi.fn() } }, {
    sessionId: sid,
    promptId,
    promptType: 'request_user_input_request',
    response: { answers: { ok: { type: 'confirm', value: true } } },
    respondedBy: 'desktop',
  });
};

const answerQuestion = (sendMessageHandler: () => unknown, questionId: string) => {
  registerAskUserQuestionAnswerHandler({ sendMessageHandler } as any);
  return h.handlers.get('claude-code:answer-question')!({}, { questionId, answers: { Q: 'stale' }, sessionId: sid });
};

describe('an answer for a card with no live waiter', () => {
  it('closes its own form and leaves the live form and its turn alone', async () => {
    const liveForm = vi.fn();
    h.ipcMain.on(`request-user-input-response:${sid}:toolu_live`, vi.fn());
    h.ipcMain.on(`request-user-input-response:${sid}:__fallback__`, liveForm);
    noteLiveInteractivePrompt(sid);
    const resume = vi.fn(async () => undefined);
    configureRequestUserInputResume(resume);
    try {
      expect(await respondToForm('toolu_stale')).toMatchObject({ success: true });

      expect(liveForm).not.toHaveBeenCalled();
      expect(h.rows).toEqual([expect.objectContaining({ toolUseId: 'toolu_stale', result: expect.objectContaining({ cancelled: false }) })]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(resume).not.toHaveBeenCalled();
      // NIM-7649: the answer still reaches the agent, once the running turn ends.
      expect([...h.queued.values()]).toEqual([expect.objectContaining({
        sessionId: sid,
        prompt: expect.stringContaining('"ok"'),
        documentContext: { promptOrigin: 'interactive-question' },
      })]);
      expect(await respondToForm('toolu_stale')).toMatchObject({ success: false });
      expect(h.queued.size).toBe(1);
    } finally {
      clearLiveInteractivePrompt(sid);
    }
  });

  it('closes its own question and leaves the live question and its turn alone', async () => {
    const liveQuestion = vi.fn();
    h.ipcMain.on(`ask-user-question-response:${sid}:toolu_live`, vi.fn());
    h.ipcMain.on(`ask-user-question:${sid}`, liveQuestion);
    noteLiveInteractivePrompt(sid);
    const sendMessageHandler = vi.fn();
    try {
      expect(await answerQuestion(sendMessageHandler, 'toolu_stale')).toEqual({ success: true });

      expect(liveQuestion).not.toHaveBeenCalled();
      expect(h.rows).toEqual([expect.objectContaining({ toolUseId: 'toolu_stale' })]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(sendMessageHandler).not.toHaveBeenCalled();
      // NIM-7649: queued instead of dropped.
      expect([...h.queued.values()]).toEqual([expect.objectContaining({
        sessionId: sid,
        prompt: '[Resuming after answering a question]\n\nQ: stale',
        documentContext: { promptOrigin: 'interactive-question' },
      })]);
    } finally {
      clearLiveInteractivePrompt(sid);
    }
  });

  it('still reaches a fallback waiter on a provider whose waiter ids do not match its cards', async () => {
    h.provider = 'opencode';
    const waiter = vi.fn();
    h.ipcMain.on(`request-user-input-response:${sid}:__fallback__`, waiter);

    expect(await respondToForm('toolu_card')).toMatchObject({ success: true });

    expect(waiter).toHaveBeenCalledWith(null, expect.objectContaining({ promptId: 'toolu_card' }));
    expect(h.rows).toEqual([]);
  });
});

// agy (Gemini) ends an MCP tool call after 3 minutes and its model carries on
// without the answer. The card stays open, so the answer usually arrives while
// that turn is still running; resuming there would cut the turn off.
describe('a Gemini answer given after agy stopped waiting', () => {
  beforeEach(() => { h.provider = 'antigravity-gemini-agent'; });

  it('waits for the running turn to end instead of replacing it', async () => {
    h.runningTurns.add(sid);
    const resume = vi.fn(async () => undefined);
    configureRequestUserInputResume(resume);
    const sendMessageHandler = vi.fn();

    expect(await respondToForm('call_form')).toMatchObject({ success: true });
    expect(await answerQuestion(sendMessageHandler, 'call_question')).toEqual({ success: true });
    await new Promise((resolve) => setImmediate(resolve));

    expect(resume).not.toHaveBeenCalled();
    expect(sendMessageHandler).not.toHaveBeenCalled();
    expect(h.rows.map((row) => row.toolUseId)).toEqual(['call_form', 'call_question']);
    expect([...h.queued.values()].map((row) => row.prompt)).toEqual([
      expect.stringContaining('"ok"'),
      expect.stringMatching(/^\[Resuming after answering a question\]\s+Q: stale$/),
    ]);
  });

  it('asks the queue to deliver each answer after saving it', async () => {
    // The turn can end while the answer is being saved. Its own end-of-turn
    // queue check then finds nothing, and without a drive request of its own
    // the saved answer would sit in the queue with its card already closed.
    h.runningTurns.add(sid);
    const drive = (sessionId: string, workspacePath: string) => {
      h.drives.push({ sessionId, workspacePath, queued: h.queued.size });
      return Promise.resolve({ kind: 'deferred' });
    };
    configureRequestUserInputResume(vi.fn(async () => undefined), undefined, drive);
    registerAskUserQuestionAnswerHandler({
      sendMessageHandler: vi.fn(),
      publishQueueStateToSync: vi.fn(async () => undefined),
      driveQueuedPrompts: drive,
    } as any);

    expect(await respondToForm('call_form')).toMatchObject({ success: true });
    expect(await h.handlers.get('claude-code:answer-question')!({}, { questionId: 'call_question', answers: { Q: 'late' }, sessionId: sid }))
      .toEqual({ success: true });

    expect(h.drives).toEqual([
      { sessionId: sid, workspacePath: '/ws', queued: 1 },
      { sessionId: sid, workspacePath: '/ws', queued: 2 },
    ]);
  });

  it('resumes the session with the answer once the turn is over', async () => {
    const resume = vi.fn(async () => undefined);
    configureRequestUserInputResume(resume);
    const sendMessageHandler = vi.fn();

    expect(await respondToForm('call_form')).toMatchObject({ success: true });
    expect(await answerQuestion(sendMessageHandler, 'call_question')).toEqual({ success: true });
    await new Promise((resolve) => setImmediate(resolve));

    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: sid, message: expect.stringContaining('"ok"') }));
    expect(sendMessageHandler).toHaveBeenCalledTimes(1);
    expect(h.queued.size).toBe(0);
  });

  it('leaves other providers resuming straight away', async () => {
    h.provider = 'claude-code';
    h.runningTurns.add(sid);
    const resume = vi.fn(async () => undefined);
    configureRequestUserInputResume(resume);

    expect(await respondToForm('call_form')).toMatchObject({ success: true });
    await new Promise((resolve) => setImmediate(resolve));

    expect(resume).toHaveBeenCalledTimes(1);
    expect(h.queued.size).toBe(0);
  });
});

// Round 2: Cancel had the same cross-card fallback. On a dead MCP card it either
// did nothing (another question's listener swallowed it, the reservation was
// spent, and the card could neither close nor be answered) or aborted whatever
// turn was running, background subagents included.
describe('Cancel on a card with no live waiter', () => {
  const cancel = (questionId: string) => {
    registerInteractivePromptHandlers({ sendMessageHandler: vi.fn(), driveQueuedPrompts: vi.fn(), publishQueueStateToSync: vi.fn() } as any);
    return h.handlers.get('claude-code:cancel-question')!({}, { questionId, sessionId: sid });
  };

  it.each([
    ['another question is live', true],
    ['nothing else is live', false],
  ])('closes its own card and never aborts the turn when %s', async (_label, otherLive) => {
    const provider = { rejectAskUserQuestion: vi.fn(), abort: vi.fn() };
    h.providerInstance = provider;
    const liveQuestion = vi.fn();
    if (otherLive) {
      h.ipcMain.on(`ask-user-question-response:${sid}:toolu_live`, vi.fn());
      h.ipcMain.on(`ask-user-question:${sid}`, liveQuestion);
      noteLiveInteractivePrompt(sid);
    }
    try {
      expect(await cancel('toolu_stale')).toMatchObject({ success: true });

      expect(liveQuestion).not.toHaveBeenCalled();
      expect(provider.abort).not.toHaveBeenCalled();
      expect(h.rows).toEqual([expect.objectContaining({ toolUseId: 'toolu_stale', result: expect.objectContaining({ cancelled: true }) })]);
      // The live question still owns the session's pending-prompt bit.
      expect(vi.mocked(setSessionPendingPrompt).mock.calls.some(([id, on]) => id === sid && on === false)).toBe(!otherLive);
    } finally {
      if (otherLive) clearLiveInteractivePrompt(sid);
    }
  });

  it('still rejects a question the provider holds and stops its turn', async () => {
    const provider = { rejectAskUserQuestion: vi.fn(), abort: vi.fn() };
    h.providerInstance = provider;
    openPrompt(sid, 'toolu_sdk', 'decision');

    expect(await cancel('toolu_sdk')).toEqual({ success: true });

    expect(provider.rejectAskUserQuestion).toHaveBeenCalledWith('toolu_sdk', expect.any(Error));
    expect(provider.abort).toHaveBeenCalledTimes(1);
    // The provider logs this card's cancelled result itself.
    expect(h.rows).toEqual([]);
  });

  it('keeps the turn running when the provider answers the cancel as a dismissal', async () => {
    // A CLI advertising ask_user_question_unanswered_v1 takes the dismissal as
    // an answer, so the model reads it and continues; aborting would discard it.
    const provider = { rejectAskUserQuestion: vi.fn().mockReturnValue('dismissed'), abort: vi.fn() };
    h.providerInstance = provider;
    openPrompt(sid, 'toolu_sdk_dismiss', 'decision');

    expect(await cancel('toolu_sdk_dismiss')).toEqual({ success: true });

    expect(provider.rejectAskUserQuestion).toHaveBeenCalledWith('toolu_sdk_dismiss', expect.any(Error));
    expect(provider.abort).not.toHaveBeenCalled();
  });
});
