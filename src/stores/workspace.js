import { normalizeElicitation } from '../services/claude/elicitation'
import { defineStore } from 'pinia'
import { listen } from '@tauri-apps/api/event'
import { desktop } from '../services/desktop'
import { attachmentPrompt } from '../services/attachments'
import { preferredChange } from '../services/changes'
import { parseClaudeEvent } from '../services/claude/parser'
import { normalizePermissionRequest } from '../services/claude/permissions'
import { normalizeQuestionRequest } from '../services/claude/questions'
import { createQueuedMessage, prioritizeQueuedMessage, resetQueuedMessage, takeNextQueuedMessage } from '../services/claude/queue'
import { withRuntimeGuidance } from '../services/claude/runtime'
import { externalSkillPrompt } from '../services/skills'
import { fileSelectionsPrompt, projectFileOpenMode } from '../services/localFiles'
import { configuredModel, removeMigratedLegacySettings } from '../services/claude/settings'
import { applyRunTimelineEvent } from '../services/claude/timeline'
import { applyResponseTextEvent } from '../services/claude/responseText'
import { applyBackgroundTaskEvent, applyRunTaskEvent } from '../services/claude/tasks'
import { diagnosticMessage, isClaudeStartupError, isUnsupportedMediaError } from '../services/claude/diagnostics'
import { canRecoverMedia, mediaFallbackRequest } from '../services/claude/mediaFallback'
import { contextForModel, contextModelKey, contextStatus, shouldAutoCompact } from '../services/claude/context'
import { applyDisplaySettings, normalizeConversationDensity } from '../services/displaySettings'

const defaultSettings = {
  command: 'claude',
  args: [],
  env: {},
  permissionMode: 'acceptEdits',
  theme: 'system',
  editor: 'vscode',
  sidebarMode: 'focused',
  language: 'en',
  conversationDensity: 'comfortable',
}

let diffRequestId = 0
let filePreviewRequestId = 0
let changesRequestId = 0
const changesRefreshes = new Map()

function conciseTitle(content) {
  const title = content.replace(/\s+/g, ' ').trim()
  return title.length > 28 ? `${title.slice(0, 28)}…` : title || 'New Conversation'
}

function snippetOnlyMessage(language, count) {
  return language === 'zh-CN'
    ? `请查看以下 ${count} 个代码片段。`
    : `Please review the following ${count} code snippet${count === 1 ? '' : 's'}.`
}

function moveRelative(items, sourceId, targetId, position = 'before') {
  if (sourceId === targetId) return items
  const source = items.find((item) => item.id === sourceId)
  if (!source || !items.some((item) => item.id === targetId)) return items
  const remaining = items.filter((item) => item.id !== sourceId)
  const targetIndex = remaining.findIndex((item) => item.id === targetId)
  const insertIndex = targetIndex + (position === 'after' ? 1 : 0)
  const next = [...remaining.slice(0, insertIndex), source, ...remaining.slice(insertIndex)]
  return next.every((item, index) => item.id === items[index]?.id) ? items : next
}

function newRun(operation = 'chat', context = null, compaction = 'manual', contextModel = '') {
  const activities = operation === 'compact' ? [{ id: 'compact', label: 'Compacting context', status: 'running' }] : []
  return {
    runId: null,
    operation,
    compaction: operation === 'compact' ? compaction : '',
    content: '',
    activities,
    timeline: activities.map((activity) => ({ id: `activity:${activity.id}`, type: 'activity', activity })),
    streamBlocks: {},
    streamMessageId: '',
    timelineSequence: 0,
    tasks: [],
    taskToolUses: {},
    status: 'starting',
    error: '',
    finalized: false,
    sawPartialText: false,
    receivedResult: false,
    resultValueType: 'missing',
    permissionDenied: false,
    diagnosticKind: '',
    compactResult: operation === 'compact' ? 'pending' : '',
    mcpRuntime: null,
    context: context
      ? contextForModel(context, contextModel)
      : { tokens: 0, window: 0, measured: false, model: contextModelKey(contextModel), modelWindows: {} },
  }
}

function storedContext(stats, fallbackModel = '') {
  if (!stats) return null
  return {
    tokens: Number(stats.tokens || 0),
    window: Number(stats.window || 0),
    cumulativeTokens: Number(stats.cumulativeTokens || 0),
    measured: stats.source === 'claude-transcript',
    source: stats.source || '',
    model: contextModelKey(stats.model || fallbackModel),
    modelWindows: stats.modelWindows && typeof stats.modelWindows === 'object' ? { ...stats.modelWindows } : {},
    lastCompactedAt: stats.lastCompactedAt || null,
  }
}

function conversationModel(conversation, claudeSettings, settings) {
  return contextModelKey(conversation?.model || configuredModel(claudeSettings, settings))
}

export const useWorkspaceStore = defineStore('workspace', {
  state: () => ({
    projects: [],
    conversations: [],
    conversationsByProject: {},
    messages: {},
    attachmentsByMessage: {},
    activeProjectId: null,
    activeConversationId: null,
    settings: { ...defaultSettings },
    claudeSettings: {},
    claudeSettingsContent: '{}\n',
    claudeSettingsPath: '',
    claudeSettingsError: '',
    contextStats: {},
    mcpRuntimeByConversation: {},
    health: null,
    claudeUnavailableOpen: false,
    runs: {},
    queuedMessages: {},
    drafts: {},
    attachmentDrafts: {},
    snippetDrafts: {},
    changes: {},
    gitEnvironments: {},
    loading: true,
    error: '',
    settingsOpen: false,
    languageRestartRequired: false,
    permissionsOpen: false,
    permissionRequests: [],
    questionRequests: [],
    elicitationRequests: [],
    sidebarCollapsed: false,
    previewAttachment: null,
    filePreview: null,
    workspaceView: 'conversation',
    diffDrawer: null,
    environmentPanel: false,
    gitOperationBusy: false,
    eventUnlisten: null,
  }),

  getters: {
    activeProject: (state) => state.projects.find((item) => item.id === state.activeProjectId) || null,
    activeConversation: (state) => state.conversations.find((item) => item.id === state.activeConversationId) || null,
    activeMessages(state) { return state.messages[state.activeConversationId] || [] },
    activeAttachments(state) {
      return Object.fromEntries(this.activeMessages.map((message) => [message.id, state.attachmentsByMessage[message.id] || []]))
    },
    activeRun(state) { return state.runs[state.activeConversationId] || null },
    activePermissionRequest: (state) => state.permissionRequests[0] || null,
    activeElicitationRequest: (state) => state.elicitationRequests[0] || null,
    activeQuestionRequest: (state) => state.questionRequests[0] || null,
    activeQueuedMessages(state) { return state.queuedMessages[state.activeConversationId] || [] },
    activeContext(state) {
      const env = this.claudeSettings?.env || {}
      const current = state.runs[state.activeConversationId]?.context || state.contextStats[state.activeConversationId] || {}
      const model = conversationModel(this.activeConversation, this.claudeSettings, state.settings)
      return contextStatus(current, env, model)
    },
    activeChanges(state) { return state.changes[state.activeProjectId] || [] },
    activeGitEnvironment(state) {
      return state.gitEnvironments[state.activeProjectId] || {
        isRepository: false, branch: '', upstream: '', ahead: 0, behind: 0, additions: 0, deletions: 0,
      }
    },
    activeProjectHasRun(state) {
      const conversationIds = new Set((state.conversationsByProject[state.activeProjectId] || []).map((item) => item.id))
      return Object.keys(state.runs).some((conversationId) => conversationIds.has(conversationId))
    },
    projectConversations: (state) => (projectId) => state.conversationsByProject[projectId] || [],
    conversationById: (state) => (id) => state.conversations.find((item) => item.id === id)
      || Object.values(state.conversationsByProject).flat().find((item) => item.id === id)
      || null,
  },

  actions: {
    async init() {
      this.loading = true
      try {
        this.settings = { ...defaultSettings, ...(await desktop.loadSettings()) }
        this.languageRestartRequired = await desktop.syncAppLanguage(this.settings.language)
        await this.reloadClaudeSettings()
        this.projects = await desktop.listProjects()
        this.eventUnlisten = await listen('claude-event', ({ payload }) => this.handleClaudeEvent(payload))
        await this.refreshHealth()
        if (this.projects[0]) await this.selectProject(this.projects[0].id)
        if (this.settings.sidebarMode === 'tree') await this.loadSidebarConversations()
      } catch (error) {
        this.error = String(error)
      } finally {
        this.loading = false
      }
    },

    async refreshHealth() {
      try {
        this.health = await desktop.checkClaude(this.settings.command, this.settings.env)
      } catch (error) {
        // A missing interpreter can reject the probe; keep the rest of app initialization running.
        this.health = { available: false, error: String(error) }
      }
      this.claudeUnavailableOpen = !this.health.available
    },

    reportClaudeStartError(error) {
      if (isClaudeStartupError(error)) {
        this.health = { available: false, error: String(error) }
        this.claudeUnavailableOpen = true
        this.error = ''
      } else {
        this.error = String(error)
      }
    },

    async reloadClaudeSettings() {
      const file = await desktop.loadClaudeSettings()
      this.claudeSettingsContent = file.content
      this.claudeSettingsPath = file.path
      try {
        const parsed = JSON.parse(file.content)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Settings must be a JSON object')
        this.claudeSettings = parsed
        this.claudeSettingsError = ''
      } catch (error) {
        this.claudeSettings = null
        this.claudeSettingsError = String(error)
      }
    },

    async addProject(path) {
      const project = await desktop.addProject(path)
      this.projects = [project, ...this.projects.filter((item) => item.id !== project.id)]
      await this.selectProject(project.id)
      if (!this.conversations.length) await this.newConversation()
    },

    async selectProject(id, conversationId = null) {
      if (this.activeProjectId === id && this.conversations.length) {
        if (conversationId && conversationId !== this.activeConversationId) await this.selectConversation(conversationId)
        return
      }
      this.activeProjectId = id
      this.filePreview = null
      this.workspaceView = 'conversation'
      this.environmentPanel = false
      await desktop.touchProject(id)
      this.conversations = await this.loadProjectConversations(id, true)
      const first = this.conversations.find((item) => item.id === conversationId) || this.conversations[0]
      this.activeConversationId = null
      if (first) await this.selectConversation(first.id)
      await this.refreshChanges()
    },

    async loadProjectConversations(projectId, force = false) {
      if (!force && this.conversationsByProject[projectId]) return this.conversationsByProject[projectId]
      const conversations = await desktop.listConversations(projectId)
      this.conversationsByProject[projectId] = conversations
      if (this.activeProjectId === projectId) this.conversations = conversations
      return conversations
    },

    async loadSidebarConversations() {
      await Promise.all(this.projects.map((project) => this.loadProjectConversations(project.id)))
    },

    async setSidebarMode(mode) {
      if (!['focused', 'tree'].includes(mode) || this.settings.sidebarMode === mode) return
      this.settings = { ...this.settings, sidebarMode: mode }
      await desktop.saveSettings(this.settings)
      if (mode === 'tree') await this.loadSidebarConversations()
    },

    async setLanguage(language) {
      if (!['en', 'zh-CN'].includes(language) || this.settings.language === language) return
      this.settings = { ...this.settings, language }
      if (typeof document !== 'undefined') document.documentElement.lang = language
      await desktop.saveSettings(this.settings)
      this.languageRestartRequired = await desktop.syncAppLanguage(language)
      return this.languageRestartRequired
    },

    async removeProject(project) {
      await desktop.removeProject(project.id)
      this.projects = this.projects.filter((item) => item.id !== project.id)
      delete this.conversationsByProject[project.id]
      if (this.activeProjectId !== project.id) return
      this.activeProjectId = null
      this.activeConversationId = null
      this.conversations = []
      if (this.projects[0]) await this.selectProject(this.projects[0].id)
    },

    async newConversation(projectId = this.activeProjectId) {
      // Direct Vue event bindings may pass a MouseEvent; never let it replace the selected project id.
      const targetProjectId = typeof projectId === 'string' ? projectId : this.activeProjectId
      if (!targetProjectId) return
      if (this.activeProjectId !== targetProjectId) await this.selectProject(targetProjectId)
      const conversation = await desktop.createConversation(targetProjectId)
      this.conversations.unshift(conversation)
      this.conversationsByProject[targetProjectId] = this.conversations
      this.messages[conversation.id] = []
      this.activeConversationId = conversation.id
    },

    setDraft(conversationId, content) {
      if (!conversationId) return
      const draft = String(content || '')
      if (draft) this.drafts[conversationId] = draft
      else delete this.drafts[conversationId]
    },

    appendAttachmentDrafts(conversationId, attachments) {
      if (!conversationId || !attachments?.length) return
      this.attachmentDrafts[conversationId] = [
        ...(this.attachmentDrafts[conversationId] || []),
        ...attachments,
      ]
    },

    removeAttachmentDraft(conversationId, attachmentId) {
      if (!conversationId || !attachmentId) return
      const remaining = (this.attachmentDrafts[conversationId] || []).filter((item) => item.id !== attachmentId)
      if (remaining.length) this.attachmentDrafts[conversationId] = remaining
      else delete this.attachmentDrafts[conversationId]
    },

    clearAttachmentDrafts(conversationId) {
      if (conversationId) delete this.attachmentDrafts[conversationId]
    },

    addSnippetDraft(conversationId, snippet) {
      if (!conversationId || !snippet?.content || !snippet.path) return
      const current = this.snippetDrafts[conversationId] || []
      const duplicate = current.some((item) => item.path === snippet.path
        && item.startLine === snippet.startLine
        && item.endLine === snippet.endLine
        && item.content === snippet.content)
      if (duplicate) return
      this.snippetDrafts[conversationId] = [...current, { ...snippet, id: crypto.randomUUID() }]
    },

    clearSnippetDrafts(conversationId) {
      if (conversationId) delete this.snippetDrafts[conversationId]
    },

    async selectConversation(id) {
      this.activeConversationId = id
      this.workspaceView = 'conversation'
      await desktop.touchConversation(id)
      try {
        const context = await desktop.refreshContextStats(id)
        // Legacy rows have no model identity. Keep that identity empty so an
        // explicit current model cannot accidentally inherit a stale window.
        if (context) this.contextStats[id] = storedContext(context)
      } catch {
        // Context telemetry is optional and must not block opening a conversation.
      }
      if (!this.messages[id]) {
        const [messages, attachments] = await Promise.all([desktop.listMessages(id), desktop.listAttachments(id)])
        this.messages[id] = messages
        for (const attachment of attachments) {
          if (!attachment.messageId) continue
          ;(this.attachmentsByMessage[attachment.messageId] ||= []).push(attachment)
        }
      }
    },

    async renameConversation(conversation, title) {
      await desktop.renameConversation(conversation.id, title)
      const nextTitle = title.trim()
      conversation.title = nextTitle
      for (const conversations of Object.values(this.conversationsByProject)) {
        const match = conversations.find((item) => item.id === conversation.id)
        if (match) match.title = nextTitle
      }
    },

    async updateConversationRuntime(conversationId, runtime) {
      const conversation = this.conversationById(conversationId)
      if (!conversation) return
      const previousModel = conversationModel(conversation, this.claudeSettings, this.settings)
      const model = String(runtime.model || '').trim() || null
      const effort = runtime.effort && runtime.effort !== 'auto' ? runtime.effort : null
      await desktop.updateConversationRuntime(conversationId, model, effort)
      for (const conversations of Object.values(this.conversationsByProject)) {
        const match = conversations.find((item) => item.id === conversationId)
        if (match) Object.assign(match, { model, effort })
      }
      const activeMatch = this.conversations.find((item) => item.id === conversationId)
      if (activeMatch) Object.assign(activeMatch, { model, effort })
      const nextModel = conversationModel({ ...conversation, model }, this.claudeSettings, this.settings)
      if (previousModel !== nextModel && this.contextStats[conversationId]) {
        const current = this.contextStats[conversationId]
        const currentModel = contextModelKey(current.model)
        const modelWindows = { ...(current.modelWindows || {}) }
        if (currentModel && current.window > 0) modelWindows[currentModel] = current.window
        this.contextStats[conversationId] = contextForModel({ ...current, model: currentModel, modelWindows }, nextModel)
      }
    },

    async deleteConversation(conversation) {
      await desktop.deleteConversation(conversation.id)
      delete this.runs[conversation.id]
      this.permissionRequests = this.permissionRequests.filter((request) => request.conversationId !== conversation.id)
      this.questionRequests = this.questionRequests.filter((request) => request.conversationId !== conversation.id)
      this.elicitationRequests = this.elicitationRequests.filter((request) => request.conversationId !== conversation.id)
      const projectId = conversation.projectId
      const remaining = (this.conversationsByProject[projectId] || []).filter((item) => item.id !== conversation.id)
      this.conversationsByProject[projectId] = remaining
      if (this.activeProjectId === projectId) this.conversations = remaining
      for (const message of this.messages[conversation.id] || []) delete this.attachmentsByMessage[message.id]
      delete this.messages[conversation.id]
      delete this.queuedMessages[conversation.id]
      delete this.drafts[conversation.id]
      delete this.attachmentDrafts[conversation.id]
      delete this.snippetDrafts[conversation.id]
      delete this.mcpRuntimeByConversation[conversation.id]
      if (this.activeConversationId === conversation.id) {
        this.activeConversationId = null
        if (this.conversations[0]) await this.selectConversation(this.conversations[0].id)
      }
    },

    async reorderProjects(sourceId, targetId, position = 'before') {
      const previous = this.projects
      const next = moveRelative(previous, sourceId, targetId, position)
      if (next === previous) return
      this.projects = next
      try {
        await desktop.reorderProjects(next.map((item) => item.id))
      } catch (error) {
        this.projects = previous
        throw error
      }
    },

    async reorderConversations(projectId, sourceId, targetId, position = 'before') {
      const previous = this.conversationsByProject[projectId] || []
      const next = moveRelative(previous, sourceId, targetId, position)
      if (next === previous) return
      this.conversationsByProject[projectId] = next
      if (this.activeProjectId === projectId) this.conversations = next
      try {
        await desktop.reorderConversations(projectId, next.map((item) => item.id))
      } catch (error) {
        this.conversationsByProject[projectId] = previous
        if (this.activeProjectId === projectId) this.conversations = previous
        throw error
      }
    },

    async sendMessage(content, attachments = [], skill = null, snippets = []) {
      const conversation = this.activeConversation
      const project = this.activeProject
      const cleanContent = content.trim()
      if (!conversation || !project || (!cleanContent && !attachments.length && !snippets.length)) return
      const queued = createQueuedMessage({
        id: crypto.randomUUID(),
        // Queue the effective model, not only an explicit conversation
        // override. Profile changes while a message waits must not alter the
        // context limit used for that message.
        conversation: {
          ...conversation,
          model: conversationModel(conversation, this.claudeSettings, this.settings) || null,
        },
        project,
        content: cleanContent,
        attachments,
        snippets,
        skill,
        createdAt: new Date().toISOString(),
      })
      ;(this.queuedMessages[conversation.id] ||= []).push(queued)
      if (!this.runs[conversation.id]) await this.dispatchNextQueued(conversation.id)
    },

    async dispatchMessage(queued) {
      if (!queued || this.runs[queued.conversationId]) return
      const previousMessages = this.messages[queued.conversationId] || []
      const hasPreviousUserMessage = previousMessages.some((message) => message.role === 'user')
      const content = queued.content || (queued.snippets.length
        ? snippetOnlyMessage(this.settings.language, queued.snippets.length)
        : '请查看附件。')
      const contextModel = contextModelKey(queued.model || configuredModel(this.claudeSettings, this.settings))
      await this.startChatRun({
        conversationId: queued.conversationId,
        sessionId: queued.sessionId,
        projectPath: queued.projectPath,
        prompt: withRuntimeGuidance(fileSelectionsPrompt(attachmentPrompt(externalSkillPrompt(content, queued.skill), queued.attachments), queued.snippets)),
        resume: hasPreviousUserMessage,
        command: this.settings.command,
        args: [...(this.settings.args || [])],
        env: { ...this.settings.env },
        permissionMode: this.settings.permissionMode,
        operation: 'chat',
        contextModel,
        skillPath: queued.skill?.path || null,
        model: queued.model,
        effort: queued.effort,
      }, null, async () => {
        const userMessage = await desktop.saveMessage(queued.conversationId, 'user', content, queued.snippets)
        if (queued.attachments.length) {
          await desktop.linkAttachments(userMessage.id, queued.attachments.map((item) => item.id))
          this.attachmentsByMessage[userMessage.id] = queued.attachments.map((item) => ({ ...item, messageId: userMessage.id }))
        }
        previousMessages.push(userMessage)
        this.messages[queued.conversationId] = previousMessages
        const conversation = this.conversations.find((item) => item.id === queued.conversationId)
        if (conversation?.title === 'New Conversation') {
          await this.renameConversation(conversation, conciseTitle(queued.content || queued.snippets[0]?.path || queued.attachments[0]?.name || 'New Conversation'))
        }
      })
    },

    async startChatRun(request, previousRun = null, prepare = null) {
      const { conversationId, contextModel } = request
      this.runs[conversationId] = newRun(
        'chat',
        this.contextStats[conversationId],
        'manual',
        contextModel,
      )
      const run = this.runs[conversationId]
      run.request = request
      run.previousRunId = previousRun?.runId
      run.launchPending = true
      delete this.mcpRuntimeByConversation[conversationId]
      try {
        // Reserve this conversation before saving the user message. The next
        // send must queue even during the asynchronous persistence after steering.
        if (prepare) await prepare()
        if (this.runs[conversationId] !== run || run.exitReceived) return
        const runId = await desktop.sendClaude(request)
        if (this.runs[conversationId] !== run || run.exitReceived) return
        run.launchPending = false
        run.runId = runId
        // Stop/steer may arrive while the backend is preparing the recovered session.
        if (run.status === 'stopping') await desktop.stopClaude(conversationId)
        else if (run.status === 'steering') await desktop.interruptClaude(conversationId)
      } catch (error) {
        if (this.runs[conversationId] !== run || run.exitReceived) return
        const steering = run.status === 'steering'
        run.status = run.status === 'stopping' ? 'stopped' : steering ? 'interrupted' : 'error'
        run.error = String(error)
        run.diagnosticKind = request.recoverMedia ? 'unsupported-media' : 'run-error'
        run.runId ||= previousRun?.runId
        this.reportClaudeStartError(error)
        await this.finishRun(conversationId, steering)
      }
    },

    removeQueuedMessage(conversationId, messageId) {
      const messages = this.queuedMessages[conversationId] || []
      this.queuedMessages[conversationId] = messages.filter((item) => item.id !== messageId || item.status === 'steering')
    },

    async sendQueuedMessageNow(conversationId, messageId) {
      if (this.runs[conversationId]) return this.steerQueuedMessage(conversationId, messageId)
      this.queuedMessages[conversationId] = prioritizeQueuedMessage(this.queuedMessages[conversationId] || [], messageId)
      await this.dispatchNextQueued(conversationId)
    },

    async steerQueuedMessage(conversationId, messageId) {
      const run = this.runs[conversationId]
      if (!run || run.status === 'steering' || run.status === 'stopping') return
      const messages = this.queuedMessages[conversationId] || []
      if (!messages.some((item) => item.id === messageId)) return
      const previousStatus = run.status
      this.queuedMessages[conversationId] = prioritizeQueuedMessage(messages, messageId)
      run.status = 'steering'
      if (run.launchPending) return
      try {
        await desktop.interruptClaude(conversationId)
      } catch (error) {
        this.queuedMessages[conversationId] = resetQueuedMessage(this.queuedMessages[conversationId], messageId)
        run.status = previousStatus
        // If the result won the race, normal queue dispatch will take over on exit.
        if (previousStatus !== 'complete') {
          run.error = String(error)
          this.error = String(error)
        }
      }
    },

    async dispatchNextQueued(conversationId, { skipAutoCompact = false } = {}) {
      if (this.runs[conversationId]) return
      const pending = this.queuedMessages[conversationId] || []
      if (!pending.length) return
      const nextModel = contextModelKey(pending[0].model || configuredModel(this.claudeSettings, this.settings))
      if (!skipAutoCompact && shouldAutoCompact(
        this.contextStats[conversationId],
        this.claudeSettings?.env || {},
        nextModel,
      )) {
        const outcome = await this.startCompaction(conversationId, 'automatic', {
          model: pending[0].model,
          contextModel: nextModel,
          effort: pending[0].effort,
        })
        // A failed start must pause the queued message just like a failed
        // compaction run. Only missing history/runtime makes compaction inapplicable.
        if (outcome !== 'unavailable') return
      }
      const [next, rest] = takeNextQueuedMessage(pending)
      if (!next) return
      this.queuedMessages[conversationId] = rest
      await this.dispatchMessage(next)
    },

    async stopClaude(conversationId = this.activeConversationId) {
      if (!conversationId || !this.runs[conversationId]) return
      this.runs[conversationId].status = 'stopping'
      if (this.runs[conversationId].launchPending) return
      try { await desktop.stopClaude(conversationId) } catch (error) { this.runs[conversationId].error = String(error) }
    },

    async respondPermission(requestId, decision) {
      const request = this.permissionRequests.find((item) => item.requestId === requestId)
      if (!request || request.responding) return
      request.responding = true
      try {
        await desktop.respondClaudePermission(request.conversationId, request.runId, request.requestId, decision)
        this.permissionRequests = this.permissionRequests.filter((item) => item.requestId !== requestId)
      } catch (error) {
        // A failed control-channel write cannot be retried safely with the same request id.
        this.permissionRequests = this.permissionRequests.filter((item) => item.requestId !== requestId)
        this.error = String(error)
      }
    },

    async respondQuestion(requestId, answers = {}, cancelled = false) {
      const request = this.questionRequests.find((item) => item.requestId === requestId)
      if (!request || request.responding) return
      request.responding = true
      try {
        await desktop.respondClaudeQuestion(
          request.conversationId, request.runId, request.requestId, answers, cancelled,
        )
        this.questionRequests = this.questionRequests.filter((item) => item.requestId !== requestId)
      } catch (error) {
        // The backend consumes a control request before writing its response, so it cannot be retried safely.
        this.questionRequests = this.questionRequests.filter((item) => item.requestId !== requestId)
        this.error = String(error)
      }
    },

    async respondElicitation(request, action, content = null) {
      if (request.responding) return
      request.responding = true
      try {
        await desktop.respondClaudeElicitation(request.conversationId, request.runId, request.requestId, action, content)
        this.elicitationRequests = this.elicitationRequests.filter((item) => item !== request)
      } catch (error) {
        request.responding = false
        if (this.elicitationRequests.includes(request)) this.error = String(error)
      }
    },

    handleClaudeEvent(payload) {
      if (['session_notice', 'background_notice', 'background_response'].includes(payload.kind)) {
        const message = payload.data
        const messages = this.messages[payload.conversationId]
        // Unloaded conversations read the backend-persisted notice on selection.
        const role = payload.kind === 'background_response' ? 'assistant' : 'system'
        if (message?.role === role && message.conversationId === payload.conversationId
          && messages && !messages.some((item) => item.id === message.id)) messages.push(message)
        if (payload.kind === 'session_notice') delete this.mcpRuntimeByConversation[payload.conversationId]
        return
      }
      const run = this.runs[payload.conversationId]
      if (!run || run.exitReceived || run.previousRunId === payload.runId || (run.runId && run.runId !== payload.runId)) return
      if (payload.kind === 'interaction_cancelled') {
        const belongsToRequest = (item) => item.requestId === payload.data?.requestId
          && item.conversationId === payload.conversationId && item.runId === payload.runId
        this.permissionRequests = this.permissionRequests.filter((item) => !belongsToRequest(item))
        this.questionRequests = this.questionRequests.filter((item) => !belongsToRequest(item))
        this.elicitationRequests = this.elicitationRequests.filter((item) => !belongsToRequest(item))
        return
      }
      if (payload.kind === 'interaction_unsupported') {
        this.error = 'claude-desk:unsupported-interaction'
        return
      }
      if (payload.kind === 'elicitation') {
        if (!payload.data?.requestId) return
        const request = normalizeElicitation(payload.data, payload.conversationId, payload.runId)
        if (!request) {
          this.error = 'claude-desk:unsupported-interaction'
          desktop.respondClaudeElicitation(payload.conversationId, payload.runId, payload.data.requestId, 'decline', null)
            .catch((error) => { this.error = String(error) })
        } else if (!this.elicitationRequests.some((item) => item.requestId === request.requestId)) {
          this.elicitationRequests.push(request)
        }
        return
      }
      if (payload.kind === 'permission') {
        const request = normalizePermissionRequest(payload.data, payload.conversationId, payload.runId)
        if (request && !this.permissionRequests.some((item) => item.requestId === request.requestId)) {
          this.permissionRequests.push(request)
        }
        return
      }
      if (payload.kind === 'question') {
        const request = normalizeQuestionRequest(payload.data, payload.conversationId, payload.runId)
        if (request && !this.questionRequests.some((item) => item.requestId === request.requestId)) {
          this.questionRequests.push(request)
        } else if (!request && payload.data?.requestId) {
          // Never leave Claude blocked if a future or malformed question cannot be rendered safely.
          desktop.respondClaudeQuestion(
            payload.conversationId, payload.runId, payload.data.requestId, {}, true,
          ).catch((error) => { this.error = String(error) })
        }
        return
      }
      if (payload.kind === 'started') {
        if (this.health?.available === false) {
          this.health = null
          this.claudeUnavailableOpen = false
        }
        run.runId = payload.runId
        if (run.status === 'starting') run.status = 'running'
        if (payload.data?.sessionId) {
          const conversation = this.conversationById(payload.conversationId)
          if (conversation) conversation.claudeSessionId = payload.data.sessionId
        }
        if (payload.data?.recoveredSession) {
          run.recoveredSession = true
          run.context = { ...run.context, tokens: 0, window: 0, cumulativeTokens: 0, measured: false }
          delete this.contextStats[payload.conversationId]
        }
      }
      // stderr also carries non-fatal provider diagnostics. The backend keeps a
      // bounded, redacted copy for exports; only structured errors belong in the UI.
      if (payload.kind === 'context') {
        const context = storedContext(payload.data, run.context.model)
        if (context) Object.assign(run.context, context)
      }
      if (payload.kind === 'error') {
        if (run.status !== 'steering' && run.status !== 'stopping') {
          run.status = 'error'
          run.error = payload.data?.message || 'Claude stopped unexpectedly.'
          if (isUnsupportedMediaError(run.error)) run.diagnosticKind = 'unsupported-media'
        }
      }
      if (payload.kind === 'stream') {
        for (const event of parseClaudeEvent(payload.data)) {
          if (event.type === 'api-error' && !['stopping', 'steering'].includes(run.status)) {
            run.status = 'error'
            run.error = event.message
            if (isUnsupportedMediaError(event.message)) run.diagnosticKind = 'unsupported-media'
          }
          if (applyBackgroundTaskEvent(run, event) || applyRunTaskEvent(run, event)) continue
          if (applyResponseTextEvent(run, event)) continue
          if (applyRunTimelineEvent(run, event)) continue
          if (event.type === 'compact-result') {
            run.compactResult = event.success ? 'success' : 'failed'
            if (event.success && (!run.contextCompacted || event.boundary)) {
              run.contextCompacted = true
              Object.assign(run.context, {
                tokens: event.tokens ?? 0, measured: event.tokens != null, estimated: false,
                source: event.tokens != null ? 'claude-transcript' : 'compacted-pending',
                lastCompactedAt: new Date().toISOString(),
              })
            }
            if (!event.success) {
              run.status = 'error'
              run.error = event.error || 'Claude could not compact this conversation.'
            }
          }
          if (event.type === 'usage') Object.assign(run.context, { tokens: event.tokens, measured: true, estimated: false, source: 'claude-transcript' })
          if (event.type === 'mcp-runtime') {
            run.mcpRuntime = { ...event.runtime, runId: payload.runId }
            const observed = this.mcpRuntimeByConversation[payload.conversationId]
            // A late init frame must not replace a newer live capability query.
            if (observed?.runId !== payload.runId || observed?.source !== 'live') {
              this.mcpRuntimeByConversation[payload.conversationId] = run.mcpRuntime
            }
          }
          if (event.type === 'result') {
            run.receivedResult = true
            run.resultValueType = event.valueType
            if (!run.content && event.text && !event.error) run.content = event.text
            if (event.cumulativeTokens) run.context.cumulativeTokens = event.cumulativeTokens
            if (event.contextWindow) {
              run.context.window = event.contextWindow
              if (run.context.model) {
                run.context.modelWindows = {
                  ...(run.context.modelWindows || {}),
                  [run.context.model]: event.contextWindow,
                }
              }
            }
            if (event.permissionDenials.length) run.permissionDenied = true
            if (event.error) {
              if (run.status !== 'stopping' && run.status !== 'steering') { run.status = 'error'; run.error = event.errorMessage }
              if (isUnsupportedMediaError(event.errorMessage)) run.diagnosticKind = 'unsupported-media'
            } else if (!['stopping', 'steering', 'error'].includes(run.status)) run.status = 'finishing'
          }
        }
      }
      if (payload.kind === 'turn_complete' || payload.kind === 'exit') {
        run.exitReceived = true
        let shouldContinue = false
        if (run.status === 'steering') run.status = 'interrupted'
        else if (!payload.data?.success && run.status !== 'stopping' && run.status !== 'error') {
          run.status = 'error'
          run.error ||= 'Claude exited before completing the response.'
          run.diagnosticKind = 'run-error'
        } else if (payload.data?.success && run.operation === 'compact' && run.compactResult !== 'success' && !['stopping', 'error'].includes(run.status)) {
          run.status = 'error'
          run.error = 'Claude did not confirm that context compaction completed.'
          run.diagnosticKind = 'run-error'
        } else if (payload.data?.success && run.operation === 'chat' && !run.content.trim() && run.status !== 'stopping' && run.status !== 'error') {
          // A zero-exit process without answer text is not a successful product response.
          // Keep queued follow-ups paused so the user can inspect or retry deliberately.
          run.status = 'error'
          run.error = 'Claude returned no response text.'
          run.diagnosticKind = 'empty-response'
        } else if (run.status !== 'error') {
          run.status = run.status === 'stopping' ? 'stopped' : 'complete'
          shouldContinue = run.status === 'complete'
        }
        if (run.status === 'error' && !run.diagnosticKind) run.diagnosticKind = 'run-error'
        if (run.status === 'interrupted') shouldContinue = true
        this.finishRun(payload.conversationId, shouldContinue)
      }
    },

    async finishRun(conversationId, shouldContinue) {
      const finishedRun = this.runs[conversationId]
      const runId = finishedRun?.runId
      this.permissionRequests = this.permissionRequests.filter((request) => (
        request.conversationId !== conversationId || request.runId !== runId
      ))
      this.questionRequests = this.questionRequests.filter((request) => (
        request.conversationId !== conversationId || request.runId !== runId
      ))
      this.elicitationRequests = this.elicitationRequests.filter((request) => (
        request.conversationId !== conversationId || request.runId !== runId
      ))
      if (canRecoverMedia(finishedRun)) {
        await this.startChatRun(mediaFallbackRequest(finishedRun.request), finishedRun)
        return
      }
      await this.finalizeRun(conversationId)
      if (this.runs[conversationId] !== finishedRun) return
      delete this.runs[conversationId]
      if (shouldContinue) {
        await this.dispatchNextQueued(conversationId, { skipAutoCompact: finishedRun?.operation === 'compact' })
      }
    },

    async finalizeRun(conversationId) {
      const run = this.runs[conversationId]
      if (!run || run.finalized) return
      run.finalized = true
      if (run.recoveredSession) {
        try {
          const message = await desktop.saveMessage(conversationId, 'system', run.request?.recoverMedia
            ? 'claude-desk:media-skipped' : 'claude-desk:media-recovered')
          ;(this.messages[conversationId] ||= []).push(message)
        } catch (error) { run.error = String(error) }
      }
      for (const activity of run.activities) if (activity.status === 'running') activity.status = run.status === 'complete' ? 'success' : 'error'
      if (run.context.measured || run.context.window || run.context.source === 'compacted-pending') this.contextStats[conversationId] = { ...run.context }
      if (run.operation === 'compact' && run.status === 'complete') {
        const compactedAt = new Date().toISOString()
        this.contextStats[conversationId] = { ...run.context, lastCompactedAt: compactedAt }
        try {
          const content = run.compaction === 'automatic'
            ? 'Context compacted automatically · Pending message sent afterward'
            : 'Context compacted manually · Full transcript remains available'
          const message = await desktop.saveMessage(conversationId, 'system', content)
          ;(this.messages[conversationId] ||= []).push(message)
        } catch (error) { run.error = String(error) }
      } else {
        if (run.operation === 'compact' && run.compaction === 'automatic' && run.status === 'error') {
          try {
            const message = await desktop.saveMessage(
              conversationId,
              'system',
              'Automatic context compaction failed · Pending message paused',
            )
            ;(this.messages[conversationId] ||= []).push(message)
          } catch (error) { run.error = String(error) }
        }
        const partial = run.content.trim()
        const content = run.status === 'interrupted' && partial
          ? `${partial}\n\n> 已根据补充内容中断，并继续处理新要求。`
          : partial || (run.status === 'stopped' ? '已停止。' : '')
        if (content) {
          try {
            const message = await desktop.saveMessage(conversationId, 'assistant', content)
            ;(this.messages[conversationId] ||= []).push(message)
            run.content = ''
          } catch (error) { run.error = String(error) }
        }
        if (run.status === 'error' && run.diagnosticKind && run.runId) {
          const content = diagnosticMessage(run.diagnosticKind, run.runId)
          if (content) {
            try {
              const message = await desktop.saveMessage(conversationId, 'system', content)
              ;(this.messages[conversationId] ||= []).push(message)
            } catch (error) { run.error = String(error) }
          }
        }
      }
      await this.refreshChanges()
    },

    async refreshChanges() {
      const project = this.activeProject
      if (!project) return
      if (changesRefreshes.has(project.id)) return changesRefreshes.get(project.id)
      const requestId = ++changesRequestId
      const refresh = Promise.all([
        desktop.gitStatus(project.path),
        desktop.gitEnvironment(project.path),
      ]).then(([changes, environment]) => {
        if (requestId !== changesRequestId || this.activeProjectId !== project.id) return
        this.changes[project.id] = changes
        this.gitEnvironments[project.id] = environment
        if (this.diffDrawer && !changes.some((file) => file.path === this.diffDrawer.file.path)) this.diffDrawer = null
      }).finally(() => {
        if (changesRefreshes.get(project.id) === refresh) changesRefreshes.delete(project.id)
      })
      changesRefreshes.set(project.id, refresh)
      return refresh
    },

    async openEnvironment() {
      if (!this.activeProject) return
      this.environmentPanel = true
      try { await this.refreshChanges() } catch (error) { this.error = String(error) }
    },

    async openDiff(file) {
      if (!file || !this.activeProject) return
      const requestId = ++diffRequestId
      this.diffDrawer = { file, content: '', loading: true, error: '', requestId }
      try {
        const content = await desktop.gitDiff(this.activeProject.path, file.path)
        if (this.diffDrawer?.requestId === requestId) Object.assign(this.diffDrawer, { content, loading: false })
      } catch (error) {
        if (this.diffDrawer?.requestId === requestId) Object.assign(this.diffDrawer, { error: String(error), loading: false })
      }
    },

    async openChanges() {
      const file = preferredChange(this.activeChanges)
      this.environmentPanel = false
      if (file) await this.openDiff(file)
    },

    async commitProjectChanges(message, push) {
      if (!this.activeProject || !this.activeChanges.length || this.activeProjectHasRun || this.gitOperationBusy) return null
      this.gitOperationBusy = true
      try {
        const result = await desktop.gitCommit(this.activeProject.path, message, Boolean(push))
        await this.refreshChanges()
        return result
      } finally {
        this.gitOperationBusy = false
      }
    },

    async openFile(path, line = null, forceInternal = false) {
      if (!this.activeProject) return
      if (!forceInternal && this.settings.editor !== 'claude-desk') {
        try { await desktop.openInEditor(path, line, this.settings.editor) } catch (error) { this.error = String(error) }
        return
      }
      const requestId = ++filePreviewRequestId
      this.filePreview = {
        path,
        relativePath: path,
        name: path.split('/').pop() || 'file',
        content: '',
        size: 0,
        loading: true,
        error: '',
        requestId,
      }
      this.workspaceView = 'files'
      try {
        const file = await desktop.readProjectFile(this.activeProject.path, path)
        if (this.filePreview?.requestId === requestId) Object.assign(this.filePreview, file, { loading: false })
      } catch (error) {
        if (this.filePreview?.requestId === requestId) Object.assign(this.filePreview, { error: String(error), loading: false })
      }
    },

    async openResolvedLocalFile(file) {
      if (!this.activeProject || !file?.path) return
      const mode = projectFileOpenMode(file.name || file.path)
      if (mode === 'image') {
        this.previewAttachment = { ...file, kind: 'image' }
        return
      }
      try {
        if (mode === 'html') await desktop.openProjectHtml(this.activeProject.path, file.path)
        else if (mode === 'reveal') await desktop.revealProjectFile(this.activeProject.path, file.path)
        else await this.openFile(file.path)
      } catch (error) { this.error = String(error) }
    },

    closeFilePreview() {
      this.filePreview = null
      this.workspaceView = 'conversation'
    },

    async saveAppSettings(settings) {
      this.settings = {
        ...defaultSettings,
        ...settings,
        conversationDensity: normalizeConversationDensity(settings.conversationDensity),
      }
      await desktop.saveSettings(this.settings)
      await this.refreshHealth()
      this.settingsOpen = false
      applyDisplaySettings(this.settings)
    },

    async saveConfiguration(content, generalSettings) {
      const file = await desktop.saveClaudeSettings(content)
      this.claudeSettingsContent = file.content
      this.claudeSettingsPath = file.path
      this.claudeSettings = JSON.parse(file.content)
      this.claudeSettingsError = ''
      this.settings = {
        ...defaultSettings,
        ...removeMigratedLegacySettings(this.settings),
        ...generalSettings,
        conversationDensity: normalizeConversationDensity(generalSettings.conversationDensity),
      }
      await desktop.saveSettings(this.settings)
      await this.refreshHealth()
      applyDisplaySettings(this.settings)
      this.settingsOpen = false
    },

    async startCompaction(conversationId, compaction = 'manual', runtime = {}) {
      const conversation = this.conversationById(conversationId)
      const project = this.projects.find((item) => item.id === conversation?.projectId)
      const hasHistory = (this.messages[conversationId] || []).some((message) => message.role === 'user')
      if (!conversation || !project || !hasHistory || this.runs[conversation.id]) return 'unavailable'
      // Match the model/effort snapshot used by normal dispatch. An omitted
      // default model used to restart the CLI (and its MCP children) on /compact.
      const model = contextModelKey((Object.prototype.hasOwnProperty.call(runtime, 'model')
        ? runtime.model : conversation.model) || configuredModel(this.claudeSettings, this.settings))
      const effort = Object.prototype.hasOwnProperty.call(runtime, 'effort') ? runtime.effort : conversation.effort
      const contextModel = contextModelKey(runtime.contextModel || model)
      this.runs[conversation.id] = newRun(
        'compact',
        this.contextStats[conversation.id],
        compaction,
        contextModel,
      )
      const run = this.runs[conversation.id]
      run.launchPending = true
      delete this.mcpRuntimeByConversation[conversation.id]
      try {
        const runId = await desktop.sendClaude({
          conversationId: conversation.id,
          sessionId: conversation.claudeSessionId,
          projectPath: project.path,
          prompt: '/compact Preserve the current plan, changed files, unresolved decisions, and latest test results.',
          resume: true,
          command: this.settings.command,
          args: this.settings.args,
          env: this.settings.env,
          permissionMode: this.settings.permissionMode,
          operation: 'compact',
          contextModel,
          model: model || null,
          effort: effort || null,
        })
        if (this.runs[conversation.id] !== run || run.exitReceived) return 'started'
        run.launchPending = false
        run.runId = runId
        if (run.status === 'stopping') await desktop.stopClaude(conversation.id)
        else if (run.status === 'steering') await desktop.interruptClaude(conversation.id)
        return 'started'
      } catch (error) {
        if (this.runs[conversation.id] !== run || run.exitReceived) return 'failed'
        const steering = run.status === 'steering'
        run.launchPending = false
        run.status = run.status === 'stopping' ? 'stopped' : steering ? 'interrupted' : 'error'
        run.error = String(error)
        this.reportClaudeStartError(error)
        await this.finishRun(conversation.id, steering)
        return 'failed'
      }
    },

    async compactConversation() {
      if (!this.activeConversationId) return 'unavailable'
      return this.startCompaction(this.activeConversationId, 'manual')
    },

    async savePermissionMode(permissionMode) {
      this.settings = { ...this.settings, permissionMode }
      await desktop.saveSettings(this.settings)
      this.permissionsOpen = false
    },
  },
})
