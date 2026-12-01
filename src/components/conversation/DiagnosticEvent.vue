<script setup>
import { computed, ref, watch } from 'vue'
import { AlertTriangle, Download } from 'lucide-vue-next'
import { save } from '@tauri-apps/plugin-dialog'
import { desktop } from '../../services/desktop'
import { useI18n } from '../../services/i18n'
import { useWorkspaceStore } from '../../stores/workspace'
import { diagnosticAdvice } from '../../services/claude/diagnostics'
import { safeMcpDetail } from '../../services/mcpStatus'

const props = defineProps({ diagnostic: { type: Object, required: true }, conversationId: { type: String, required: true } })
const { t } = useI18n()
const store = useWorkspaceStore()
const diagnosticStatus = ref('idle')
const detail = ref('')
const advice = computed(() => diagnosticAdvice(detail.value))
const kind = computed(() => props.diagnostic.kind === 'unsupported-media' ? 'media' : props.diagnostic.kind === 'empty-response' ? 'empty' : 'error')
watch(() => [props.conversationId, props.diagnostic.runId], async ([conversationId, runId], _, onCleanup) => {
  let stale = false
  onCleanup(() => { stale = true })
  detail.value = ''
  diagnosticStatus.value = 'idle'
  try {
    const result = await desktop.readRunDiagnosticError(conversationId, runId)
    if (!stale) detail.value = safeMcpDetail(result)
  } catch { /* Old or pruned records retain the explicit fallback and export action. */ }
}, { immediate: true })

async function exportDiagnostic() {
  if (!props.diagnostic || diagnosticStatus.value === 'saving') return
  try {
    const destination = await save({
      title: t('diagnostic.exportTitle'),
      defaultPath: `claude-desk-diagnostic-${props.diagnostic.runId}.json`,
    })
    if (!destination) return
    diagnosticStatus.value = 'saving'
    await desktop.exportRunDiagnostic(props.conversationId, props.diagnostic.runId, destination)
    diagnosticStatus.value = 'saved'
  } catch (error) {
    diagnosticStatus.value = 'idle'
    store.error = String(error)
  }
}

</script>

<template>
  <article class="diagnostic-event" role="status">
    <AlertTriangle :size="17" />
    <div>
      <strong>{{ t(`diagnostic.${kind}Title`) }}</strong>
      <span>{{ t(advice || `diagnostic.${kind}Body`) }}</span>
      <pre v-if="detail">{{ detail }}</pre>
    </div>
    <button :disabled="diagnosticStatus === 'saving'" @click="exportDiagnostic"><Download :size="14" />{{ t(diagnosticStatus === 'saving' ? 'diagnostic.exporting' : diagnosticStatus === 'saved' ? 'diagnostic.exported' : 'diagnostic.export') }}</button>
  </article>
</template>
