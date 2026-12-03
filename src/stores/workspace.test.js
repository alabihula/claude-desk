import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('../services/desktop', () => ({
  desktop: {
    checkClaude: vi.fn(),
    saveMessage: vi.fn(),
    linkAttachments: vi.fn(),
    sendClaude: vi.fn(),
    respondClaudePermission: vi.fn(),
    respondClaudeQuestion: vi.fn(),
    respondClaudeElicitation: vi.fn(),
    interruptClaude: vi.fn(),
    stopClaude: vi.fn(),
    removeProject: vi.fn(),
    reorderProjects: vi.fn(),
    reorderConversations: vi.fn(),
    saveSettings: vi.fn(),
    syncAppLanguage: vi.fn(),
    restartApp: vi.fn(),
    touchProject: vi.fn(),
    touchConversation: vi.fn(),
    createConversation: vi.fn(),
    refreshContextStats: vi.fn(),
    listMessages: vi.fn(),
    listAttachments: vi.fn(),
    listConversations: vi.fn(),
    gitStatus: vi.fn(),
    gitEnvironment: vi.fn(),
    gitCommit: vi.fn(),
    renameConversation: vi.fn(),
    updateConversationRuntime: vi.fn(),
    readProjectFile: vi.fn(),
    openInEditor: vi.fn(),
    openProjectHtml: vi.fn(),
    revealProjectFile: vi.fn(),
  },
}))

import { desktop } from '../services/desktop'
import { useWorkspaceStore } from './workspace'

function runningRun(status = 'running', content = '') {
  return {
    runId: 'run-current',
    operation: 'chat',
    content,
    activities: [],
    timeline: [],
    tasks: [],
    taskToolUses: {},
    status,
    error: '',
    finalized: false,
    sawPartialText: false,
    permissionDenied: false,
    context: { tokens: 0, window: 0, measured: false },
  }
}

function setupStore() {
  const store = useWorkspaceStore()
  store.projects = [{ id: 'project-1', path: '/tmp/project' }]
  store.conversations = [{ id: 'conversation-1', projectId: 'project-1', claudeSessionId: 'session-1', title: 'Conversation' }]
  store.conversationsByProject['project-1'] = store.conversations
  store.activeProjectId = 'project-1'
  store.activeConversationId = 'conversation-1'
  store.messages['conversation-1'] = [{ id: 'old-user', role: 'user', content: 'start' }]
  return store
}

describe('workspace supplemental messages', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    let messageId = 0
    desktop.saveMessage.mockImplementation(async (conversationId, role, content, snippets = []) => ({ id: `message-${++messageId}`, conversationId, role, content, snippets }))
    desktop.sendClaude.mockResolvedValue('run-next')
    desktop.interruptClaude.mockResolvedValue()
    desktop.respondClaudePermission.mockResolvedValue()
    desktop.respondClaudeQuestion.mockResolvedValue()
    desktop.respondClaudeElicitation.mockResolvedValue()
    desktop.createConversation.mockResolvedValue({ id: 'conversation-new', projectId: 'project-1', title: 'New conversation' })
    desktop.listConversations.mockResolvedValue([])
    desktop.listMessages.mockResolvedValue([])
    desktop.listAttachments.mockResolvedValue([])
    desktop.gitStatus.mockResolvedValue([])
    desktop.gitEnvironment.mockResolvedValue({
      isRepository: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, additions: 0, deletions: 0,
    })
    desktop.refreshContextStats.mockResolvedValue(null)
    desktop.syncAppLanguage.mockResolvedValue(false)
  })

  it('does not invent a retry without the original runtime request', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    await store.sendMessage('只回答文字')
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind: 'stream', data: {
      type: 'assistant', isApiErrorMessage: true, error: 'unknown',
      message: { content: [{ type: 'text', text: 'API Error: 400 Model only support text input' }] },
    } })
    expect(store.activeRun.diagnosticKind).toBe('unsupported-media')
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind: 'exit', data: { success: false } })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(desktop.sendClaude).not.toHaveBeenCalled()
    expect(store.activeMessages.some((m) => m.content === 'claude-desk:diagnostic:unsupported-media:run-current')).toBe(true)
  })

  it('shows guidance for failed health probes without rejecting app initialization', async () => {
    const store = setupStore()
    desktop.checkClaude.mockRejectedValueOnce(new Error('missing interpreter'))
    await store.refreshHealth()
    expect(store.health.available).toBe(false)
    expect(store.claudeUnavailableOpen).toBe(true)
    expect(store.error).toBe('')
    desktop.checkClaude.mockResolvedValueOnce({ available: true, version: '2.0 (Claude Code)' })
    await store.refreshHealth()
    expect(store.claudeUnavailableOpen).toBe(false)
    expect(desktop.sendClaude).not.toHaveBeenCalled()
  })

  it('replaces missing executable PATH errors with guidance and keeps the submitted message', async () => {
    const store = setupStore()
    desktop.sendClaude.mockRejectedValueOnce('Claude Code not found: `claude`. Detected PATH: private-fixture')
    await store.sendMessage('检查当前工程')
    expect(store.claudeUnavailableOpen).toBe(true)
    expect(store.health.available).toBe(false)
    expect(store.error).toBe('')
    expect(store.activeRun).toBeNull()
    expect(store.activeMessages.filter(m => m.content === '检查当前工程')).toHaveLength(1)
    expect(store.activeMessages.some(m => m.content.includes('private-fixture'))).toBe(false)

    store.claudeUnavailableOpen = false
    await store.sendMessage('继续')
    emit(store, 'old-run', 'started', {})
    expect(store.health.available).toBe(false)
    emit(store, 'run-next', 'started', {})
    expect(store.health).toBeNull()
    expect(store.claudeUnavailableOpen).toBe(false)
  })

  it('keeps API failures separate from executable guidance', async () => {
    const store = setupStore()
    desktop.sendClaude.mockRejectedValueOnce('API Error: 400 Model do not support image input')
    await store.sendMessage('请分析图片')
    expect(store.claudeUnavailableOpen).toBe(false)
    expect(store.health).toBeNull()
    expect(store.error).toContain('API Error: 400')
  })

  it('shows the same guidance for a failed compaction launch without dispatching the queue', async () => {
    const store = setupStore()
    store.queuedMessages['conversation-1'] = [{ id: 'queued', content: '之后的问题' }]
    desktop.sendClaude.mockRejectedValueOnce("Claude couldn't start: No such file or directory")
    expect(await store.startCompaction('conversation-1')).toBe('failed')
    expect(store.claudeUnavailableOpen).toBe(true)
    expect(store.error).toBe('')
    expect(store.activeRun).toBeNull()
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(desktop.sendClaude).toHaveBeenCalledOnce()
  })

  function emit(store, runId, kind, data) {
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId, kind, data })
  }

  function rejectMedia(store, runId) {
    emit(store, runId, 'stream', { type: 'assistant', isApiErrorMessage: true,
      message: { content: [{ type: 'text', text: 'API Error: 400 Model do not support image input.' }] },
    })
    emit(store, runId, 'stream', { type: 'result', is_error: true, result: 'API Error: 400 Model do not support image input.' })
  }

  it('automatically answers the original text only after exit, preserving attachments and queued order', async () => {
    const store = setupStore()
    store.messages['conversation-1'] = [] // Even the first turn must resume after a rejected tool result.
    desktop.sendClaude.mockResolvedValueOnce('run-image').mockResolvedValueOnce('run-text').mockResolvedValueOnce('run-queued')
    await store.sendMessage('H5 正常，PC 接口 404，请分析', [{ id: 'image', path: '/tmp/screenshot.png', name: 'screenshot.png' }])
    await store.sendMessage('之后再检查 nginx')
    rejectMedia(store, 'run-image')
    expect(store.activeRun.content).toBe('')
    expect(desktop.sendClaude).toHaveBeenCalledTimes(1)
    emit(store, 'run-image', 'exit', { success: false })
    await vi.waitFor(() => expect(store.activeRun.runId).toBe('run-text'))
    expect(desktop.sendClaude.mock.calls[1][0]).toMatchObject({ resume: true, recoverMedia: true, sessionId: 'session-1' })
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(store.activeMessages.filter(m => m.role === 'user')).toHaveLength(1)
    expect(desktop.linkAttachments).toHaveBeenCalledTimes(1)
    expect(Object.values(store.attachmentsByMessage).flat()).toHaveLength(1)
    emit(store, 'run-image', 'exit', { success: false }) // Late duplicate cannot finish the replacement run.
    emit(store, 'run-image', 'error', { message: 'stale error' })
    expect(store.activeRun.error).toBe('')
    emit(store, 'run-text', 'started', { recoveredSession: true, sessionId: 'recovered' })
    emit(store, 'run-text', 'stream', { type: 'result', result: '无法读图；根据文字，检查 PC 接口转发路径。' })
    emit(store, 'run-text', 'exit', { success: true })
    await vi.waitFor(() => expect(store.activeRun.runId).toBe('run-queued'))
    expect(store.activeMessages.some(m => m.content === 'claude-desk:media-skipped')).toBe(true)
    expect(store.activeMessages.some(m => m.content.includes('根据文字'))).toBe(true)
    expect(store.activeMessages.some(m => m.content.includes('diagnostic:') || m.content.includes('API Error'))).toBe(false)
    expect(desktop.sendClaude).toHaveBeenCalledTimes(3)
  })

  it('bounds recovery to one attempt and pauses the queue if the model reads media again', async () => {
    const store = setupStore()
    desktop.sendClaude.mockResolvedValueOnce('run-image').mockResolvedValueOnce('run-text')
    await store.sendMessage('请分析文字及截图')
    await store.sendMessage('排队问题')
    rejectMedia(store, 'run-image')
    emit(store, 'run-image', 'exit', { success: false })
    await vi.waitFor(() => expect(store.activeRun.runId).toBe('run-text'))
    rejectMedia(store, 'run-text')
    emit(store, 'run-text', 'exit', { success: false })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(desktop.sendClaude).toHaveBeenCalledTimes(2)
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(store.activeMessages.at(-1).content).toBe('claude-desk:diagnostic:unsupported-media:run-text')
  })

  it.each(['stop', 'steer'])('respects %s after media rejection without automatic recovery', async (action) => {
    const store = setupStore()
    await store.sendMessage('当前问题')
    await store.sendMessage('新问题')
    rejectMedia(store, 'run-next')
    if (action === 'stop') await store.stopClaude()
    else await store.steerQueuedMessage('conversation-1', store.activeQueuedMessages[0].id)
    emit(store, 'run-next', 'exit', { success: false })
    await vi.waitFor(() => expect(desktop.sendClaude).toHaveBeenCalledTimes(action === 'stop' ? 1 : 2))
    if (action === 'stop') await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(desktop.sendClaude.mock.calls.every(([request]) => !request.recoverMedia)).toBe(true)
  })

  it('honors stop while preparing recovery and ignores old events before its run id arrives', async () => {
    const store = setupStore()
    let launch
    desktop.sendClaude.mockResolvedValueOnce('run-image').mockImplementationOnce(() => new Promise(resolve => { launch = resolve }))
    await store.sendMessage('图文问题')
    rejectMedia(store, 'run-image')
    emit(store, 'run-image', 'exit', { success: false })
    emit(store, 'run-image', 'stream', { type: 'result', result: 'stale text' })
    expect(store.activeRun.content).toBe('')
    await store.stopClaude()
    expect(desktop.stopClaude).not.toHaveBeenCalled()
    launch('run-text')
    await vi.waitFor(() => expect(desktop.stopClaude).toHaveBeenCalledTimes(1))
    emit(store, 'run-text', 'exit', { success: false })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(desktop.sendClaude).toHaveBeenCalledTimes(2)
  })

  it('reports an unavailable recovery without resending a poisoned session or losing attachments', async () => {
    const store = setupStore()
    desktop.sendClaude.mockResolvedValueOnce('run-image').mockRejectedValueOnce(new Error('Cannot recover an incomplete Claude transcript'))
    await store.sendMessage('图文问题')
    rejectMedia(store, 'run-image')
    emit(store, 'run-image', 'exit', { success: false })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(desktop.sendClaude).toHaveBeenCalledTimes(2)
    expect(store.activeMessages.at(-1).content).toBe('claude-desk:diagnostic:unsupported-media:run-image')
    expect(store.activeMessages.some(m => m.content === 'claude-desk:media-skipped')).toBe(false)
  })

  it('uses the recovered persisted session for subsequent conversation messages', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun('starting')
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind: 'started', data: {
      sessionId: 'recovered-session', recoveredSession: true,
    } })
    expect(store.activeConversation.claudeSessionId).toBe('recovered-session')
    await store.sendMessage('继续')
    expect(store.activeQueuedMessages[0].sessionId).toBe('recovered-session')
  })

  it('keeps the selected project when a new-conversation click passes an event argument', async () => {
    const store = setupStore()
    store.conversations = []
    store.conversationsByProject['project-1'] = []
    store.activeConversationId = null

    await store.newConversation({ type: 'click' })

    expect(store.activeProjectId).toBe('project-1')
    expect(store.activeConversationId).toBe('conversation-new')
    expect(desktop.createConversation).toHaveBeenCalledWith('project-1')
    expect(desktop.touchProject).not.toHaveBeenCalled()
  })

  it('queues new input without persisting it while Claude is running', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    await store.sendMessage('补充：使用深色主题')

    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(store.activeQueuedMessages[0]).toMatchObject({ content: '补充：使用深色主题', status: 'queued' })
    expect(desktop.saveMessage).not.toHaveBeenCalled()
    expect(desktop.sendClaude).not.toHaveBeenCalled()
  })

  it('persists conversation runtime choices and sends a queued message with its snapshot', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    await store.updateConversationRuntime('conversation-1', { model: 'sonnet[1m]', effort: 'high' })
    await store.sendMessage('使用扩展上下文')
    await store.updateConversationRuntime('conversation-1', { model: 'opus', effort: 'max' })

    expect(desktop.updateConversationRuntime).toHaveBeenNthCalledWith(1, 'conversation-1', 'sonnet[1m]', 'high')
    expect(store.activeQueuedMessages[0]).toMatchObject({ model: 'sonnet[1m]', effort: 'high' })

    delete store.runs['conversation-1']
    await store.dispatchNextQueued('conversation-1')
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({ model: 'sonnet[1m]', effort: 'high' }))
  })

  it('locks the configured profile model while a queued message waits', async () => {
    const store = setupStore()
    store.claudeSettings = { model: 'model-a', env: {} }
    store.runs['conversation-1'] = runningRun()

    await store.sendMessage('使用当前配置发送')
    store.claudeSettings = { model: 'model-b', env: {} }
    delete store.runs['conversation-1']
    await store.dispatchNextQueued('conversation-1')

    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({
      model: 'model-a',
      contextModel: 'model-a',
    }))
  })

  it('refreshes the percentage from a cached window when the model changes', async () => {
    const store = setupStore()
    store.conversations[0].model = 'model-a'
    store.contextStats['conversation-1'] = {
      tokens: 186000,
      window: 200000,
      model: 'model-a',
      modelWindows: { 'model-a': 200000, 'model-b': 1000000 },
      measured: true,
      source: 'claude-transcript',
    }

    await store.updateConversationRuntime('conversation-1', { model: 'model-b', effort: 'auto' })

    expect(store.activeContext).toMatchObject({
      model: 'model-b', window: 1000000, percentage: 19, windowPending: false,
    })
  })

  it('does not compact an unseen model against the previous model window', async () => {
    const store = setupStore()
    store.conversations[0].model = 'model-a'
    store.contextStats['conversation-1'] = {
      tokens: 186000,
      window: 200000,
      model: 'model-a',
      modelWindows: { 'model-a': 200000 },
      measured: true,
      source: 'claude-transcript',
    }
    await store.updateConversationRuntime('conversation-1', { model: 'model-b', effort: 'auto' })

    expect(store.activeContext).toMatchObject({ model: 'model-b', window: 0, windowPending: true })
    await store.sendMessage('先确认新模型容量')

    expect(desktop.sendClaude).toHaveBeenCalledTimes(1)
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'chat', model: 'model-b', contextModel: 'model-b',
    }))
  })

  it('prioritizes the selected supplement and interrupts the current run', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    await store.sendMessage('first')
    await store.sendMessage('second')
    const secondId = store.activeQueuedMessages[1].id

    await store.steerQueuedMessage('conversation-1', secondId)

    expect(store.activeQueuedMessages.map((item) => item.content)).toEqual(['second', 'first'])
    expect(store.activeQueuedMessages[0].status).toBe('steering')
    expect(store.activeRun.status).toBe('steering')
    expect(desktop.interruptClaude).toHaveBeenCalledWith('conversation-1')
  })

  it('queues a second send while persisting the message selected by immediate adjustment', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    await store.sendMessage('adjusted request')
    await store.steerQueuedMessage('conversation-1', store.activeQueuedMessages[0].id)
    let finishSaving
    desktop.saveMessage.mockImplementationOnce((conversationId, role, content) => new Promise((resolve) => {
      finishSaving = () => resolve({ id: 'adjusted-message', conversationId, role, content })
    }))
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind: 'turn_complete', data: { success: true } })
    await vi.waitFor(() => expect(finishSaving).toBeTypeOf('function'))
    await store.sendMessage('follow-up during persistence')

    expect(store.activeRun).toMatchObject({ launchPending: true })
    expect(store.activeQueuedMessages.map(({ content }) => content)).toEqual(['follow-up during persistence'])
    expect(desktop.sendClaude).not.toHaveBeenCalled()
    finishSaving()
    await vi.waitFor(() => expect(desktop.sendClaude).toHaveBeenCalledTimes(1))
    expect(desktop.sendClaude.mock.calls[0][0].prompt).toContain('adjusted request')
  })

  it('persists the completed answer then automatically dispatches the next supplement', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun('complete', '当前回答完成')
    await store.sendMessage('继续检查边界条件')

    await store.finishRun('conversation-1', true)

    expect(store.activeQueuedMessages).toEqual([])
    expect(store.activeMessages.at(-2)).toMatchObject({ role: 'assistant', content: '当前回答完成' })
    expect(store.activeMessages.at(-1)).toMatchObject({ role: 'user', content: '继续检查边界条件' })
    expect(store.activeRun.runId).toBe('run-next')
    const request = desktop.sendClaude.mock.calls.at(-1)[0]
    expect(request).toEqual(expect.objectContaining({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      resume: true,
    }))
    expect(request.prompt).toMatch(/^继续检查边界条件\n\nClaude Desk download requirement:/)
  })

  it('dispatches an external skill as a readable instruction file instead of a fake slash command', async () => {
    const store = setupStore()

    await store.sendMessage('/superpowers:brainstorming 设计登录方案', [], {
      name: 'superpowers:brainstorming',
      path: '/tmp/superpowers/skills/brainstorming/SKILL.md',
    })

    expect(desktop.saveMessage).toHaveBeenCalledWith(
      'conversation-1',
      'user',
      '/superpowers:brainstorming 设计登录方案',
      [],
    )
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({
      skillPath: '/tmp/superpowers/skills/brainstorming/SKILL.md',
      prompt: expect.stringContaining('User request: 设计登录方案'),
    }))
  })

  it.each(['turn_complete', 'exit'])('waits for backend %s before declaring a successful result complete', async (kind) => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stream',
      data: { type: 'result', result: '已完成', is_error: false, usage: { input_tokens: 634000 }, modelUsage: { model: { contextWindow: 200000 } } },
    })

    expect(store.activeRun.status).toBe('finishing')
    expect(store.activeContext.measured).toBe(false)
    expect(store.activeContext.cumulativeTokens).toBe(634000)

    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind, data: { success: true } })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeMessages.at(-1)).toMatchObject({ role: 'assistant', content: '已完成' })
  })

  it.each(['stopping', 'steering', 'running'])('handles a persistent turn boundary in %s state without accepting stale events', async (status) => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun(status, 'Partial response')
    const dispatch = vi.spyOn(store, 'dispatchNextQueued').mockResolvedValue()
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind: 'turn_complete', data: { success: true } })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(dispatch).toHaveBeenCalledTimes(status === 'stopping' ? 0 : 1)
    store.runs['conversation-1'] = { ...runningRun(), runId: 'next-run' }
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind: 'exit', data: { success: false } })
    expect(store.activeRun.runId).toBe('next-run')
    expect(store.activeRun.status).toBe('running')
  })

  it('pauses queued work after an empty persistent turn', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    const dispatch = vi.spyOn(store, 'dispatchNextQueued').mockResolvedValue()
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-current', kind: 'turn_complete', data: { success: true } })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(dispatch).not.toHaveBeenCalled()
    expect(store.activeMessages.at(-1).content).toContain('empty-response')
  })

  it('does not present non-fatal stderr diagnostics as a run error', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stderr',
      data: { message: '[claude-code:unrecognized_model] {"model":"custom-latest","query_source":"sdk"}' },
    })

    expect(store.activeRun).toMatchObject({ status: 'running', error: '' })

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stream',
      data: { type: 'result', result: '回答正常完成', is_error: false },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'exit', data: { success: true, code: 0 },
    })

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeMessages.at(-1)).toMatchObject({ role: 'assistant', content: '回答正常完成' })
    expect(store.activeMessages).not.toContainEqual(expect.objectContaining({ role: 'system' }))
  })

  it('keeps the same-run MCP inventory available for the MCP panel', () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stream',
      data: {
        type: 'system', subtype: 'init', session_id: 'session-1',
        tools: ['Read', 'mcp__figma-mcp-front__get_design'],
        mcp_servers: [{ name: 'figma-mcp-front', status: 'connected' }],
      },
    })

    expect(store.mcpRuntimeByConversation['conversation-1']).toEqual({
      runId: 'run-current',
      toolCount: 1,
      servers: [{ name: 'figma-mcp-front', status: 'connected', toolCount: 1 }],
    })
  })

  it('keeps Task tool progress in a live checklist instead of raw activity rows', () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stream',
      data: { type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'create-1', name: 'TaskCreate',
        input: { activeForm: '正在编译验证', description: '运行生产构建' },
      }] } },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stream',
      data: { type: 'user', message: { content: [{
        type: 'tool_result', tool_use_id: 'create-1', content: 'Task #1 created successfully: 运行生产构建',
      }] } },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stream',
      data: { type: 'assistant', message: { content: [{
        type: 'tool_use', id: 'update-1', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' },
      }] } },
    })

    expect(store.activeRun.tasks).toEqual([expect.objectContaining({
      id: '1', subject: '正在编译验证', status: 'completed',
    })])
    expect(store.activeRun.activities).toEqual([])
    expect(store.activeRun.timeline).toEqual([])
  })

  it('persists a diagnostic event and pauses queued work when Claude exits successfully without text', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    await store.sendMessage('等本次回答后继续')

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'stream',
      data: { type: 'result', result: null, is_error: false },
    })
    expect(store.activeRun).toMatchObject({ status: 'finishing', receivedResult: true, resultValueType: 'null' })

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'exit', data: { success: true, code: 0 },
    })

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(store.activeMessages.at(-1)).toMatchObject({
      role: 'system',
      content: 'claude-desk:diagnostic:empty-response:run-current',
    })
    expect(desktop.sendClaude).not.toHaveBeenCalled()
  })

  it('persists a diagnostic event when the Claude process exits with an error', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'exit', data: { success: false, code: 1 },
    })

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeMessages.at(-1)).toMatchObject({
      role: 'system',
      content: 'claude-desk:diagnostic:run-error:run-current',
    })
  })

  it('uses transcript-backed context usage when the provider stream reports zero usage', () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'context',
      data: {
        tokens: 76304,
        window: 200000,
        cumulativeTokens: 76032,
        source: 'claude-transcript',
      },
    })

    expect(store.activeContext).toMatchObject({
      tokens: 76304,
      window: 200000,
      measured: true,
      percentage: 38,
      cumulativeTokens: 76032,
    })
  })

  it('compacts at the configured threshold before sending the next message', async () => {
    const store = setupStore()
    store.claudeSettings = { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '85' } }
    store.contextStats['conversation-1'] = {
      tokens: 170000, window: 200000, measured: true, source: 'claude-transcript',
    }

    await store.sendMessage('压缩后继续处理')

    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(store.activeQueuedMessages[0].content).toBe('压缩后继续处理')
    expect(store.activeRun).toMatchObject({ operation: 'compact', compaction: 'automatic' })
    expect(desktop.saveMessage).not.toHaveBeenCalled()
    expect(desktop.sendClaude).toHaveBeenCalledTimes(1)
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({ operation: 'compact' }))
  })

  it('compacts against the configured budget after receiving a larger provider window', async () => {
    const store = setupStore()
    store.claudeSettings = {
      model: 'gateway-model',
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '18000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '85' },
    }
    store.contextStats['conversation-1'] = {
      tokens: 16542, window: 1000000, model: 'gateway-model', source: 'claude-transcript',
    }
    expect(store.activeContext.percentage).toBe(92)
    await store.sendMessage('使用自定义窗口压缩')
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'compact', model: 'gateway-model',
    }))
    expect(store.activeQueuedMessages.map((message) => message.content)).toEqual(['使用自定义窗口压缩'])
  })

  it('sends all pending messages in order after proactive compaction succeeds', async () => {
    const store = setupStore()
    store.claudeSettings = { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '85' } }
    store.contextStats['conversation-1'] = {
      tokens: 186000, window: 200000, measured: true, source: 'claude-transcript',
    }

    await store.sendMessage('第一条待发送消息')
    await store.sendMessage('第二条待发送消息')
    expect(desktop.sendClaude).toHaveBeenCalledTimes(1)

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'stream',
      data: { type: 'system', subtype: 'status', status: null, compact_result: 'success' },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'context',
      data: { tokens: 1200, window: 200000, source: 'claude-transcript' },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'stream',
      data: { type: 'result', result: '', is_error: false },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'exit', data: { success: true, code: 0 },
    })

    await vi.waitFor(() => expect(store.activeRun?.operation).toBe('chat'))
    expect(desktop.sendClaude).toHaveBeenCalledTimes(2)
    expect(desktop.sendClaude.mock.calls.map(([request]) => request.operation)).toEqual(['compact', 'chat'])
    expect(store.activeQueuedMessages.map((message) => message.content)).toEqual(['第二条待发送消息'])
    expect(store.activeMessages.at(-2)).toMatchObject({
      role: 'system', content: 'Context compacted automatically · Pending message sent afterward',
    })
    expect(store.activeMessages.at(-1)).toMatchObject({ role: 'user', content: '第一条待发送消息' })
  })

  it('sends one queued message per compaction even if context stays above the threshold', async () => {
    const store = setupStore()
    const conversationId = 'conversation-1'
    const fullContext = { tokens: 195000, window: 200000, source: 'claude-transcript' }
    store.contextStats[conversationId] = fullContext
    desktop.sendClaude
      .mockResolvedValueOnce('compact-first').mockResolvedValueOnce('chat-first')
      .mockResolvedValueOnce('compact-second').mockResolvedValueOnce('chat-second')
    const emit = (runId, kind, data) => store.handleClaudeEvent({ conversationId, runId, kind, data })
    const finish = (runId) => emit(runId, 'turn_complete', { success: true })

    await store.sendMessage('第一条待发送消息')
    await store.sendMessage('第二条待发送消息')
    for (const suffix of ['first', 'second']) {
      const compactId = `compact-${suffix}`
      const chatId = `chat-${suffix}`
      await vi.waitFor(() => expect(store.activeRun?.runId).toBe(compactId))
      emit(compactId, 'stream', { type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: fullContext.tokens } })
      emit(compactId, 'context', fullContext)
      finish(compactId)
      finish(compactId)
      await vi.waitFor(() => expect(store.activeRun?.runId).toBe(chatId))
      emit(compactId, 'context', { ...fullContext, tokens: 1 })
      expect(store.activeContext.tokens).toBe(fullContext.tokens)
      emit(chatId, 'stream', { type: 'result', is_error: false, result: 'Done' })
      finish(chatId)
    }

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(desktop.sendClaude.mock.calls.map(([request]) => request.operation)).toEqual(['compact', 'chat', 'compact', 'chat'])
    expect(store.activeQueuedMessages).toHaveLength(0)
    expect(store.activeMessages.filter((message) => message.role === 'user').map((message) => message.content))
      .toEqual(['start', '第一条待发送消息', '第二条待发送消息'])
  })

  it('pauses follow-ups when Claude Code stops retrying native auto-compaction', async () => {
    const store = setupStore()
    const conversationId = 'conversation-1'
    const emit = (kind, data) => store.handleClaudeEvent({ conversationId, runId: 'run-next', kind, data })
    await store.sendMessage('处理模拟的大工具输出')
    await store.sendMessage('继续处理下一步')

    for (let count = 0; count < 3; count++) {
      emit('stream', { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', post_tokens: 50000 } })
      emit('context', { tokens: 195000, window: 200000, source: 'claude-transcript' })
    }
    const warning = 'Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row.'
    emit('stream', { type: 'result', is_error: true, errors: [warning] })
    expect(store.activeRun).toMatchObject({ status: 'error', error: warning })
    emit('turn_complete', { success: true })

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeQueuedMessages.map((message) => message.content)).toEqual(['继续处理下一步'])
    expect(desktop.sendClaude).toHaveBeenCalledTimes(1)
    expect(store.activeMessages.at(-1)).toMatchObject({
      role: 'system', content: 'claude-desk:diagnostic:run-error:run-next',
    })
  })

  it('keeps the pending message paused when proactive compaction is rejected', async () => {
    const store = setupStore()
    store.contextStats['conversation-1'] = {
      tokens: 195000, window: 200000, measured: true, source: 'claude-transcript',
    }

    await store.sendMessage('不要丢失这条消息')
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'stream',
      data: {
        type: 'system', subtype: 'status', status: null, compact_result: 'failed',
        compact_error: 'Provider rejected compaction.',
      },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'exit', data: { success: true, code: 0 },
    })

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(store.activeQueuedMessages[0].content).toBe('不要丢失这条消息')
    expect(desktop.sendClaude).toHaveBeenCalledTimes(1)
    expect(store.activeMessages).toContainEqual(expect.objectContaining({
      role: 'system', content: 'Automatic context compaction failed · Pending message paused',
    }))
    expect(desktop.saveMessage).toHaveBeenCalledWith(
      'conversation-1', 'system', 'claude-desk:diagnostic:run-error:run-next',
    )
  })

  it('keeps the pending message when proactive compaction cannot start', async () => {
    const store = setupStore()
    store.contextStats['conversation-1'] = {
      tokens: 195000, window: 200000, measured: true, source: 'claude-transcript',
    }
    desktop.sendClaude.mockRejectedValueOnce(new Error('Claude process unavailable'))

    await store.sendMessage('启动失败也要保留')

    expect(store.activeRun).toBeNull()
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(store.activeQueuedMessages[0].content).toBe('启动失败也要保留')
    expect(store.activeMessages.at(-1)).toMatchObject({
      role: 'system', content: 'Automatic context compaction failed · Pending message paused',
    })
    expect(store.error).toContain('Claude process unavailable')
  })

  it('sends normally when context usage is unmeasured or automatic compaction is disabled', async () => {
    const store = setupStore()
    store.contextStats['conversation-1'] = { tokens: 195000, window: 200000, measured: false }

    await store.sendMessage('未测量时直接发送')
    expect(desktop.sendClaude).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'chat' }))

    delete store.runs['conversation-1']
    store.claudeSettings = { env: { DISABLE_AUTO_COMPACT: '1' } }
    store.contextStats['conversation-1'] = {
      tokens: 195000, window: 200000, measured: true, source: 'claude-transcript',
    }
    await store.sendMessage('关闭自动压缩时直接发送')

    expect(desktop.sendClaude.mock.calls.map(([request]) => request.operation)).toEqual(['chat', 'chat'])
  })

  it('defers stop until compaction launches and does not call the stopped compaction a failure', async () => {
    const store = setupStore()
    let launched
    desktop.sendClaude.mockImplementationOnce(() => new Promise(resolve => { launched = resolve }))
    const compact = store.compactConversation()
    await store.stopClaude()
    expect(desktop.stopClaude).not.toHaveBeenCalled()
    launched('compact-run')
    await compact
    expect(desktop.stopClaude).toHaveBeenCalledWith('conversation-1')
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'compact-run', kind: 'turn_complete', data: { success: true } })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeMessages.some(message => message.content.includes('diagnostic:run-error'))).toBe(false)
  })

  it('uses the configured default model consistently for chat and manual compaction', async () => {
    const store = setupStore()
    store.claudeSettings = { model: 'configured-model' }
    await store.sendMessage('hello')
    const chat = desktop.sendClaude.mock.calls.at(-1)[0]
    delete store.runs['conversation-1']
    await store.compactConversation()
    const compact = desktop.sendClaude.mock.calls.at(-1)[0]
    expect(compact.model).toBe('configured-model')
    expect(compact.model).toBe(chat.model)
    expect(compact.effort).toBe(chat.effort)
  })

  it('uses queued effort for automatic compaction even if the conversation selection changed', async () => {
    const store = setupStore()
    store.conversations[0].effort = 'low'
    store.contextStats['conversation-1'] = { tokens: 195000, window: 200000, measured: true, model: 'queued-model' }
    store.queuedMessages['conversation-1'] = [{ model: 'queued-model', effort: 'high' }]
    await store.dispatchNextQueued('conversation-1')
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({ operation: 'compact', model: 'queued-model', effort: 'high' }))
  })

  it('accepts persisted idle-session notices without a run and does not duplicate or mark unloaded history loaded', () => {
    const store = setupStore()
    const data = { id: 'notice', conversationId: 'conversation-1', role: 'system', content: 'claude-desk:mcp-session:idle-limit' }
    const event = { conversationId: 'conversation-1', runId: '', kind: 'session_notice', data }
    store.handleClaudeEvent(event)
    store.handleClaudeEvent(event)
    expect(store.activeMessages.filter(message => message.id === 'notice')).toHaveLength(1)
    store.handleClaudeEvent({ ...event, conversationId: 'unloaded', data: { ...data, conversationId: 'unloaded' } })
    expect(store.messages.unloaded).toBeUndefined()
  })

  it('updates context usage after confirmed manual compaction', async () => {
    const store = setupStore()
    store.contextStats['conversation-1'] = {
      tokens: 22723, window: 200000, measured: true, source: 'claude-transcript',
    }

    await store.compactConversation()
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({ operation: 'compact' }))

    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'stream',
      data: { type: 'system', subtype: 'status', status: null, compact_result: 'success' },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'context',
      data: { tokens: 571, window: 200000, source: 'claude-transcript' },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'stream',
      data: { type: 'result', result: '', is_error: false },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'exit', data: { success: true, code: 0 },
    })

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeContext).toMatchObject({ tokens: 571, window: 200000, measured: true, percentage: 0 })
    expect(store.activeMessages.at(-1)).toMatchObject({
      role: 'system', content: 'Context compacted manually · Full transcript remains available',
    })
  })

  it('clears stale percentage at an older CLI compact boundary and restores it on the next reply', async () => {
    const store = setupStore()
    store.contextStats['conversation-1'] = { tokens: 190000, window: 200000, measured: true, source: 'claude-transcript' }
    await store.compactConversation()
    const emit = (kind, data) => store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-next', kind, data })
    emit('stream', { type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 190000 } })
    expect(store.activeContext).toMatchObject({ measured: false, usagePending: true })
    emit('stream', { type: 'result', is_error: false, usage: { input_tokens: 190000 } })
    emit('context', { tokens: 0, window: 200000, source: 'compacted-pending' })
    emit('turn_complete', { success: true })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeContext).toMatchObject({ measured: false, usagePending: true, percentage: 0 })
    await store.sendMessage('continue')
    expect(desktop.sendClaude.mock.calls.map(([request]) => request.operation)).toEqual(['compact', 'chat'])
    emit('stream', { type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }], usage: { input_tokens: 12000 } } })
    emit('turn_complete', { success: true })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeContext).toMatchObject({ measured: true, usagePending: false, percentage: 6 })
  })

  it('uses streamed post-compaction tokens and ignores duplicate success status', async () => {
    const store = setupStore()
    store.contextStats['conversation-1'] = { tokens: 190000, window: 200000, measured: true }
    await store.compactConversation()
    for (const data of [
      { type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 190000, post_tokens: 12000 } },
      { type: 'system', subtype: 'status', compact_result: 'success' },
      { type: 'result', is_error: false },
    ]) store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-next', kind: 'stream', data })
    store.handleClaudeEvent({ conversationId: 'conversation-1', runId: 'run-next', kind: 'turn_complete', data: { success: true } })
    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeContext).toMatchObject({ tokens: 12000, percentage: 6, measured: true, usagePending: false })
  })

  it('does not report manual compaction as complete when Claude rejects it', async () => {
    const store = setupStore()
    store.contextStats['conversation-1'] = {
      tokens: 1200, window: 200000, measured: true, source: 'claude-transcript',
    }

    await store.compactConversation()
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'stream',
      data: {
        type: 'system', subtype: 'status', status: null, compact_result: 'failed',
        compact_error: 'Not enough messages to compact.',
      },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'stream',
      data: { type: 'result', result: 'Not enough messages to compact.', is_error: false },
    })
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-next', kind: 'exit', data: { success: true, code: 0 },
    })

    await vi.waitFor(() => expect(store.activeRun).toBeNull())
    expect(store.activeContext).toMatchObject({ tokens: 1200, percentage: 1 })
    expect(store.activeMessages).not.toContainEqual(expect.objectContaining({
      content: 'Context compacted manually · Full transcript remains available',
    }))
    expect(store.activeMessages.at(-1)).toMatchObject({
      role: 'system', content: 'claude-desk:diagnostic:run-error:run-next',
    })
  })

  it('keeps a draft scoped to its conversation until it is submitted or cleared', () => {
    const store = setupStore()

    store.setDraft('conversation-1', '先别丢这段内容')
    store.setDraft('conversation-2', '另一段草稿')
    store.setDraft('conversation-1', '')

    expect(store.drafts).toEqual({ 'conversation-2': '另一段草稿' })
  })

  it('keeps attachment drafts scoped to their conversation until removed or cleared', () => {
    const store = setupStore()
    const first = { id: 'attachment-1', name: 'first.png' }
    const second = { id: 'attachment-2', name: 'second.md' }

    store.appendAttachmentDrafts('conversation-1', [first, second])
    store.appendAttachmentDrafts('conversation-2', [second])
    store.removeAttachmentDraft('conversation-1', first.id)

    expect(store.attachmentDrafts['conversation-1']).toEqual([second])
    expect(store.attachmentDrafts['conversation-2']).toEqual([second])

    store.clearAttachmentDrafts('conversation-1')
    expect(store.attachmentDrafts['conversation-1']).toBeUndefined()
  })

  it('deduplicates selected file fragments within each conversation draft', () => {
    const store = setupStore()
    const snippet = { path: 'src/main.js', startLine: 2, endLine: 3, content: 'one\ntwo' }

    store.addSnippetDraft('conversation-1', snippet)
    store.addSnippetDraft('conversation-1', snippet)
    store.addSnippetDraft('conversation-2', snippet)

    expect(store.snippetDrafts['conversation-1']).toHaveLength(1)
    expect(store.snippetDrafts['conversation-2']).toHaveLength(1)
  })

  it('keeps saved user text compact while sending full selected file context to Claude', async () => {
    const store = setupStore()
    const snippets = [{ path: 'src/main.js', startLine: 2, endLine: 3, content: 'one\ntwo' }]

    await store.sendMessage('检查这里', [], null, snippets)

    expect(desktop.saveMessage).toHaveBeenCalledWith('conversation-1', 'user', '检查这里', snippets)
    expect(store.activeMessages.at(-1).snippets).toEqual(snippets)
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('File: src/main.js (lines 2-3)\n```\none\ntwo\n```'),
    }))
  })

  it('can send selected file context without requiring editable message text', async () => {
    const store = setupStore()
    store.settings.language = 'zh-CN'
    const snippets = [{ path: 'src/main.js', startLine: 2, endLine: 2, content: 'const value = 1' }]

    await store.sendMessage('', [], null, snippets)

    expect(desktop.saveMessage).toHaveBeenCalledWith('conversation-1', 'user', '请查看以下 1 个代码片段。', snippets)
    expect(desktop.sendClaude).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.stringContaining('File: src/main.js (line 2)'),
    }))
  })

  it('reloads persisted snippets and linked dropped files with their user message', async () => {
    const store = setupStore()
    const snippets = [{ path: 'src/main.js', startLine: 2, endLine: 3, content: 'one\ntwo' }]
    const message = { id: 'saved-user', conversationId: 'conversation-1', role: 'user', content: '检查输入', snippets }
    const attachment = {
      id: 'attachment-1', conversationId: 'conversation-1', messageId: 'saved-user',
      kind: 'file', name: 'requirements.md', path: '/app-data/requirements.md', size: 32,
    }
    delete store.messages['conversation-1']
    desktop.listMessages.mockResolvedValue([message])
    desktop.listAttachments.mockResolvedValue([attachment])

    await store.selectConversation('conversation-1')

    expect(store.activeMessages).toEqual([message])
    expect(store.activeAttachments['saved-user']).toEqual([attachment])
  })

  it('links a dropped file to the saved user message so it remains visible after sending', async () => {
    const store = setupStore()
    const attachment = {
      id: 'attachment-1', conversationId: 'conversation-1', kind: 'file',
      name: 'requirements.md', path: '/app-data/requirements.md', size: 32,
    }

    await store.sendMessage('检查附件', [attachment])

    expect(desktop.linkAttachments).toHaveBeenCalledWith('message-1', ['attachment-1'])
    expect(store.activeAttachments['message-1']).toEqual([{ ...attachment, messageId: 'message-1' }])
  })

  it('keeps queued supplements paused after an explicit stop', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun('stopped')
    await store.sendMessage('暂时不要自动发送')

    await store.finishRun('conversation-1', false)

    expect(store.activeRun).toBeNull()
    expect(store.activeQueuedMessages).toHaveLength(1)
    expect(desktop.sendClaude).not.toHaveBeenCalled()
  })

  it('marks a partial assistant response when immediate steering interrupts it', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun('interrupted', '未完成的回答')

    await store.finishRun('conversation-1', false)

    expect(store.activeMessages.at(-1)).toMatchObject({
      role: 'assistant',
      content: '未完成的回答\n\n> 已根据补充内容中断，并继续处理新要求。',
    })
  })

  it('opens project files in a Claude Desk workspace tab', async () => {
    const store = setupStore()
    store.settings.editor = 'claude-desk'
    desktop.readProjectFile.mockResolvedValue({
      path: '/tmp/project/notes.md',
      name: 'notes.md',
      content: '# Notes',
      size: 7,
    })

    await store.openFile('/tmp/project/notes.md')

    expect(desktop.readProjectFile).toHaveBeenCalledWith('/tmp/project', '/tmp/project/notes.md')
    expect(store.workspaceView).toBe('files')
    expect(store.filePreview).toMatchObject({ name: 'notes.md', content: '# Notes', loading: false })
  })

  it('keeps external editor choices routed through the desktop service', async () => {
    const store = setupStore()
    store.settings.editor = 'vscode'

    await store.openFile('/tmp/project/src/main.js', 12)

    expect(desktop.openInEditor).toHaveBeenCalledWith('/tmp/project/src/main.js', 12, 'vscode')
    expect(desktop.readProjectFile).not.toHaveBeenCalled()
  })

  it('previews images, opens HTML in a browser, and reveals other deliverables', async () => {
    const store = setupStore()

    await store.openResolvedLocalFile({ name: 'panel.png', path: '/tmp/project/exports/panel.png', size: 42 })
    expect(store.previewAttachment).toMatchObject({ kind: 'image', name: 'panel.png' })

    await store.openResolvedLocalFile({ name: 'panel.html', path: '/tmp/project/exports/panel.html', size: 42 })
    expect(desktop.openProjectHtml).toHaveBeenCalledWith('/tmp/project', '/tmp/project/exports/panel.html')

    await store.openResolvedLocalFile({ name: 'report.pdf', path: '/tmp/project/exports/report.pdf', size: 42 })
    expect(desktop.revealProjectFile).toHaveBeenCalledWith('/tmp/project', '/tmp/project/exports/report.pdf')
    expect(desktop.openInEditor).not.toHaveBeenCalled()
  })

  it('keeps the current project selected when another project is removed', async () => {
    const store = setupStore()
    const otherProject = { id: 'project-2', path: '/tmp/other' }
    store.projects.push(otherProject)

    await store.removeProject(otherProject)

    expect(desktop.removeProject).toHaveBeenCalledWith('project-2')
    expect(store.activeProjectId).toBe('project-1')
    expect(store.activeConversationId).toBe('conversation-1')
  })

  it('selects the next project after removing the current project', async () => {
    const store = setupStore()
    store.projects.push({ id: 'project-2', path: '/tmp/other' })

    await store.removeProject(store.projects[0])

    expect(store.activeProjectId).toBe('project-2')
    expect(store.activeConversationId).toBeNull()
    expect(desktop.touchProject).toHaveBeenCalledWith('project-2')
  })

  it('clears committed changes and closes a stale diff preview', async () => {
    const store = setupStore()
    store.changes['project-1'] = [{ path: 'src/old.js', status: 'modified' }]
    store.diffDrawer = { file: { path: 'src/old.js', status: 'modified' }, content: 'old diff' }
    desktop.gitStatus.mockResolvedValue([])

    await store.refreshChanges()

    expect(desktop.gitStatus).toHaveBeenCalledWith('/tmp/project')
    expect(store.activeChanges).toEqual([])
    expect(store.diffDrawer).toBeNull()
  })

  it('coalesces overlapping Git refreshes for the active project', async () => {
    const store = setupStore()
    let resolveStatus
    desktop.gitStatus.mockImplementation(() => new Promise((resolve) => { resolveStatus = resolve }))

    const first = store.refreshChanges()
    const second = store.refreshChanges()
    resolveStatus([])
    await Promise.all([first, second])

    expect(desktop.gitStatus).toHaveBeenCalledTimes(1)
    expect(desktop.gitEnvironment).toHaveBeenCalledTimes(1)
  })

  it('commits and refreshes a stable project working tree', async () => {
    const store = setupStore()
    store.changes['project-1'] = [{ path: 'src/main.js', status: 'M' }]
    desktop.gitCommit.mockResolvedValue({ commit: 'abc123 feat: update', pushed: true })

    const result = await store.commitProjectChanges('feat: update', true)

    expect(desktop.gitCommit).toHaveBeenCalledWith('/tmp/project', 'feat: update', true)
    expect(result).toEqual({ commit: 'abc123 feat: update', pushed: true })
    expect(store.gitOperationBusy).toBe(false)
  })

  it('does not commit while Claude is still changing the active project', async () => {
    const store = setupStore()
    store.changes['project-1'] = [{ path: 'src/main.js', status: 'M' }]
    store.runs['conversation-1'] = runningRun()

    expect(await store.commitProjectChanges('feat: update', true)).toBeNull()
    expect(desktop.gitCommit).not.toHaveBeenCalled()
  })

  it('persists project and conversation drag ordering', async () => {
    const store = setupStore()
    store.projects = [
      { id: 'project-1', path: '/tmp/project' },
      { id: 'project-2', path: '/tmp/project-2' },
      { id: 'project-3', path: '/tmp/project-3' },
    ]
    store.conversations.push({ id: 'conversation-2', projectId: 'project-1', title: 'Second' })

    await store.reorderProjects('project-3', 'project-1')
    await store.reorderConversations('project-1', 'conversation-1', 'conversation-2', 'after')

    expect(store.projects.map((item) => item.id)).toEqual(['project-3', 'project-1', 'project-2'])
    expect(store.conversations.map((item) => item.id)).toEqual(['conversation-2', 'conversation-1'])
    expect(desktop.reorderProjects).toHaveBeenCalledWith(['project-3', 'project-1', 'project-2'])
    expect(desktop.reorderConversations).toHaveBeenCalledWith('project-1', ['conversation-2', 'conversation-1'])
  })

  it('loads every project conversation list when switching to tree mode', async () => {
    const store = setupStore()
    store.projects.push({ id: 'project-2', path: '/tmp/project-2' })
    desktop.listConversations.mockResolvedValueOnce([{ id: 'conversation-2', projectId: 'project-2', title: 'Other' }])

    await store.setSidebarMode('tree')

    expect(store.settings.sidebarMode).toBe('tree')
    expect(desktop.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ sidebarMode: 'tree' }))
    expect(desktop.listConversations).toHaveBeenCalledWith('project-2')
    expect(store.projectConversations('project-2')).toHaveLength(1)
  })

  it('persists interface language changes immediately', async () => {
    const store = setupStore()
    desktop.syncAppLanguage.mockResolvedValueOnce(true)

    await store.setLanguage('zh-CN')

    expect(store.settings.language).toBe('zh-CN')
    expect(desktop.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ language: 'zh-CN' }))
    expect(desktop.syncAppLanguage).toHaveBeenCalledWith('zh-CN')
    expect(store.languageRestartRequired).toBe(true)
  })

  it('queues a tool permission request and returns the user decision to the same run', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()

    store.handleClaudeEvent({
      conversationId: 'conversation-1',
      runId: 'run-current',
      kind: 'permission',
      data: {
        requestId: 'permission-1',
        toolName: 'mcp__github__create_issue',
        input: { title: 'Bug' },
      },
    })

    expect(store.activePermissionRequest).toMatchObject({
      requestId: 'permission-1',
      server: 'github',
      action: 'create_issue',
    })
    await store.respondPermission('permission-1', 'allowProjectTool')

    expect(desktop.respondClaudePermission).toHaveBeenCalledWith(
      'conversation-1', 'run-current', 'permission-1', 'allowProjectTool',
    )
    expect(store.activePermissionRequest).toBeNull()
  })

  it('ignores duplicate and stale permission events and clears pending requests when a run ends', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    const current = {
      conversationId: 'conversation-1', runId: 'run-current', kind: 'permission',
      data: { requestId: 'permission-1', toolName: 'Bash', input: { command: 'pnpm test' } },
    }

    store.handleClaudeEvent(current)
    store.handleClaudeEvent(current)
    store.handleClaudeEvent({ ...current, runId: 'run-old', data: { ...current.data, requestId: 'permission-old' } })

    expect(store.permissionRequests.map((request) => request.requestId)).toEqual(['permission-1'])
    await store.finishRun('conversation-1', false)
    expect(store.permissionRequests).toEqual([])
  })

  it('queues a structured Claude question and returns answers to the same run', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    store.handleClaudeEvent({
      conversationId: 'conversation-1',
      runId: 'run-current',
      kind: 'question',
      data: {
        requestId: 'question-1',
        toolName: 'AskUserQuestion',
        input: {
          questions: [{
            question: 'Which framework?',
            header: 'Framework',
            options: [{ label: 'Vue' }, { label: 'React' }],
            multiSelect: false,
          }],
        },
      },
    })

    expect(store.activeQuestionRequest).toMatchObject({
      requestId: 'question-1',
      questions: [{ prompt: 'Which framework?' }],
    })
    await store.respondQuestion('question-1', { 'Which framework?': 'Vue' })
    expect(desktop.respondClaudeQuestion).toHaveBeenCalledWith(
      'conversation-1', 'run-current', 'question-1', { 'Which framework?': 'Vue' }, false,
    )
    expect(store.activeQuestionRequest).toBeNull()
  })

  it('answers MCP elicitation and drops withdrawn requests for the matching run', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    const event = {
      conversationId: 'conversation-1', runId: 'run-current', kind: 'elicitation',
      data: { requestId: 'form', mcp_server_name: 'test', requested_schema: {
        type: 'object', required: ['color'], properties: { color: { type: 'string', enum: ['Blue'] } },
      } },
    }
    store.handleClaudeEvent(event)
    store.handleClaudeEvent(event)
    expect(store.elicitationRequests).toHaveLength(1)
    const cancel = { ...event, kind: 'interaction_cancelled', data: { requestId: 'form' } }
    store.handleClaudeEvent({ ...cancel, runId: 'run-old' })
    expect(store.activeElicitationRequest).not.toBeNull()
    await store.respondElicitation(store.activeElicitationRequest, 'accept', { color: 'Blue' })
    expect(desktop.respondClaudeElicitation).toHaveBeenCalledWith(
      'conversation-1', 'run-current', 'form', 'accept', { color: 'Blue' },
    )
    expect(store.activeElicitationRequest).toBeNull()
    store.handleClaudeEvent(event)
    store.handleClaudeEvent(cancel)
    expect(store.activeElicitationRequest).toBeNull()
  })

  it('denies malformed question events instead of leaving Claude blocked', async () => {
    const store = setupStore()
    store.runs['conversation-1'] = runningRun()
    store.handleClaudeEvent({
      conversationId: 'conversation-1', runId: 'run-current', kind: 'question',
      data: { requestId: 'question-invalid', toolName: 'AskUserQuestion', input: { questions: [] } },
    })

    expect(store.activeQuestionRequest).toBeNull()
    expect(desktop.respondClaudeQuestion).toHaveBeenCalledWith(
      'conversation-1', 'run-current', 'question-invalid', {}, true,
    )
  })
})
