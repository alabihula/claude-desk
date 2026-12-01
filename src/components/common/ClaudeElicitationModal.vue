<script setup>
import { computed, ref, watch } from 'vue'
import { openUrl } from '@tauri-apps/plugin-opener'
import { useI18n } from '../../services/i18n'
import { useWorkspaceStore } from '../../stores/workspace'

const store = useWorkspaceStore()
const { t } = useI18n()
const request = computed(() => store.activeElicitationRequest)
const values = ref(Object.create(null))
const opening = ref(false)
watch(request, (current) => {
  values.value = Object.assign(Object.create(null), Object.fromEntries(
    (current?.fields || []).filter((field) => field.defaultValue !== undefined)
      .map((field) => [field.key, field.defaultValue]),
  ))
}, { immediate: true })
const inputTypes = { email: 'email', uri: 'url', date: 'date' }

async function openLink() {
  const current = request.value
  if (opening.value) return
  opening.value = true
  try {
    await openUrl(current.url)
    if (request.value === current) await store.respondElicitation(current, 'accept')
  } catch (error) {
    store.error = String(error)
  } finally {
    opening.value = false
  }
}

function submit() {
  const current = request.value
  if (current.url) return
  const content = Object.fromEntries((current.fields || []).flatMap((field) => {
    const value = values.value[field.key]
    if (value === undefined || (value === '' && !field.required)) return []
    return [[field.key, value]]
  }))
  store.respondElicitation(current, 'accept', content)
}
</script>

<template>
  <div v-if="request" class="modal-backdrop claude-question-backdrop">
    <section class="settings-modal claude-question-modal" role="dialog" aria-modal="true" aria-labelledby="claude-mcp-input-title">
      <header><div><span class="eyebrow">{{ request.server }}</span><h2 id="claude-mcp-input-title">{{ t('elicitation.title') }}</h2></div></header>
      <form class="claude-question-body" @submit.prevent="submit" :key="request.requestId">
        <p>{{ request.message }}</p>
        <template v-if="request.url">
          <p class="elicitation-url">{{ request.url }}</p>
        </template>
        <label v-for="field in request.fields" :key="field.key" class="claude-question-custom">
          <strong>{{ field.title }}{{ field.required ? ' *' : '' }}</strong>
          <span v-if="field.description">{{ field.description }}</span>
          <select v-if="field.type === 'array'" multiple v-model="values[field.key]" :required="field.required">
            <option v-for="(choice, index) in field.choices" :key="index" :value="choice.const">{{ choice.title ?? choice.const }}</option>
          </select>
          <select v-else-if="field.choices" v-model="values[field.key]" :required="field.required">
            <option value="">{{ t('elicitation.choose') }}</option>
            <option v-for="(choice, index) in field.choices" :key="index" :value="choice.const">{{ choice.title ?? choice.const }}</option>
          </select>
          <select v-else-if="field.type === 'boolean'" v-model="values[field.key]" :required="field.required">
            <option value="">{{ t('elicitation.choose') }}</option>
            <option :value="true">{{ t('elicitation.yes') }}</option>
            <option :value="false">{{ t('elicitation.no') }}</option>
          </select>
          <input v-else-if="field.type === 'string'" v-model="values[field.key]" :type="inputTypes[field.format] || 'text'" :pattern="field.pattern" :required="field.required" :minlength="field.minLength" :maxlength="Math.min(field.maxLength ?? 4096, 4096)">
          <input v-else v-model.number="values[field.key]" type="number" :required="field.required" :min="field.minimum" :max="field.maximum" :step="field.type === 'integer' ? 1 : 'any'">
        </label>
        <footer>
          <button type="button" class="secondary-button" :disabled="request.responding || opening" @click="store.respondElicitation(request, 'cancel')">{{ t('common.cancel') }}</button>
          <button type="button" class="secondary-button" :disabled="request.responding || opening" @click="store.respondElicitation(request, 'decline')">{{ t('toolPermission.deny') }}</button>
          <button v-if="request.url" type="button" class="primary-button" :disabled="request.responding || opening" @click="openLink">{{ t('elicitation.open') }}</button>
          <button v-else type="submit" class="primary-button" :disabled="request.responding">{{ t('question.submit') }}</button>
        </footer>
      </form>
    </section>
  </div>
</template>

<style scoped>
.elicitation-url { overflow-wrap: anywhere; }
select { padding: 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--app-bg); color: var(--text); }
footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
</style>
