// MCP forms are flat. Unknown schemas are declined instead of collecting data
// with controls that cannot represent the requested values.
export function normalizeElicitation(data, conversationId, runId) {
  const request = {
    requestId: data.requestId, conversationId, runId,
    server: String(data.mcp_server_name || ''),
    message: String(data.message || '').slice(0, 4000),
    responding: false,
  }
  if (data.mode === 'url') return data.url ? { ...request, url: data.url } : null
  if (data.mode && data.mode !== 'form') return null
  const schema = data.requested_schema
  if (schema?.type !== 'object' || !schema.properties || Array.isArray(schema.properties)) return null
  const fields = Object.entries(schema.properties)
  if (fields.length > 32) return null
  const order = Array.isArray(data.property_order) ? data.property_order : []
  const fieldsByKey = new Map(fields)
  if (Array.isArray(schema.required) && schema.required.some((key) => !fieldsByKey.has(key))) return null
  const normalized = []
  for (const key of new Set([...order.filter((name) => fieldsByKey.has(name)), ...fieldsByKey.keys()])) {
    const field = fieldsByKey.get(key)
    if (!['string', 'integer', 'number', 'boolean', 'array'].includes(field?.type)) return null
    const items = field.type === 'array' ? field.items : field
    const enumValues = Array.isArray(items?.enum) ? items.enum.map((value) => ({ const: value })) : null
    const choices = enumValues || items?.oneOf || items?.anyOf
    if (choices && (!Array.isArray(choices) || choices.some((choice) => typeof choice?.const !== 'string'))) return null
    if (field.type === 'array' && !choices) return null
    normalized.push({
      key, type: field.type, choices,
      title: field.title || key, description: field.description,
      required: Array.isArray(schema.required) && schema.required.includes(key),
      minimum: field.minimum, maximum: field.maximum,
      minLength: field.minLength, maxLength: field.maxLength,
      pattern: field.pattern, format: field.format,
      defaultValue: field.default,
    })
  }
  return { ...request, fields: normalized }
}
