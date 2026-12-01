const DIAGNOSTIC_PREFIX = 'claude-desk:diagnostic:'
const DIAGNOSTIC_PATTERN = /^claude-desk:diagnostic:(empty-response|run-error|unsupported-media):([a-zA-Z0-9-]+)$/

export function isClaudeStartupError(error) {
  // Only backend launch failures belong here; API errors must keep their own recovery flow.
  const message = error instanceof Error ? error.message : String(error)
  return /^(?:Claude Code not found:|Claude couldn't start:|Claude Code command resolves to Claude Desk itself\.)/.test(message)
}

export function isUnsupportedMediaError(message = '') {
  return /only supports? text input|do(?:es)?(?: not|n't) support (?:images?|multimodal)|image input is not supported/i.test(String(message))
}

export function diagnosticMessage(kind, runId) {
  if (!['empty-response', 'run-error', 'unsupported-media'].includes(kind) || !/^[a-zA-Z0-9-]+$/.test(runId || '')) return ''
  return `${DIAGNOSTIC_PREFIX}${kind}:${runId}`
}

export function parseDiagnosticMessage(content = '') {
  const match = String(content).match(DIAGNOSTIC_PATTERN)
  return match ? { kind: match[1], runId: match[2] } : null
}

export function diagnosticAdvice(detail = '') {
  if (/No conversation found with session ID/i.test(detail)) return 'diagnostic.sessionMissing'
  if (/\b401\b|invalid.*(?:api.?key|token)|authentication_error/i.test(detail)) return 'diagnostic.auth'
  if (/\b403\b|permission_denied/i.test(detail)) return 'diagnostic.forbidden'
  if (/\b429\b|rate_limit/i.test(detail)) return 'diagnostic.rateLimit'
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|connection error/i.test(detail)) return 'diagnostic.network'
  return ''
}
