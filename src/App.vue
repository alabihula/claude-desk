<script setup>
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { FileUp, X } from 'lucide-vue-next'
import AppSidebar from './components/sidebar/AppSidebar.vue'
import DiffDrawer from './components/diff/DiffDrawer.vue'
import EnvironmentPanel from './components/diff/EnvironmentPanel.vue'
import SettingsModal from './components/common/SettingsModal.vue'
import PermissionsModal from './components/common/PermissionsModal.vue'
import ToolPermissionModal from './components/common/ToolPermissionModal.vue'
import ClaudeElicitationModal from './components/common/ClaudeElicitationModal.vue'
import ClaudeQuestionModal from './components/common/ClaudeQuestionModal.vue'
import ClaudeUnavailableModal from './components/common/ClaudeUnavailableModal.vue'
import ImageLightbox from './components/common/ImageLightbox.vue'
import Home from './views/Home.vue'
import Workspace from './views/Workspace.vue'
import { useWorkspaceStore } from './stores/workspace'
import { useI18n } from './services/i18n'
import { currentPlatform, isPrimaryShortcut } from './services/platform'
import { applyDisplaySettings } from './services/displaySettings'

const store = useWorkspaceStore()
const { t } = useI18n()
const dragging = ref(false)
const errorTranslations = {
  'The selected project directory no longer exists': 'error.projectMissing',
  'claude-desk:unsupported-interaction': 'error.unsupportedInteraction',
}

let unlistenDrag

function shortcuts(event) {
  if (store.claudeUnavailableOpen) return
  const primary = isPrimaryShortcut(event)
  if (primary && event.key.toLowerCase() === 'n') { event.preventDefault(); store.newConversation() }
  if (primary && event.key.toLowerCase() === 'k') { event.preventDefault(); window.dispatchEvent(new Event('claude-desk-focus')) }
  if (primary && event.key.toLowerCase() === 'b') { event.preventDefault(); store.sidebarCollapsed = !store.sidebarCollapsed }
  if (primary && event.key.toLowerCase() === 'p') { event.preventDefault(); store.workspaceView = 'files' }
  if (primary && event.key === ',') { event.preventDefault(); store.settingsOpen = true }
  if (event.key === 'Escape') {
    if (store.activePermissionRequest || store.activeQuestionRequest || store.activeElicitationRequest) return
    if (store.previewAttachment) store.previewAttachment = null
    else if (store.permissionsOpen) store.permissionsOpen = false
    else if (store.environmentPanel) store.environmentPanel = false
    else if (store.diffDrawer) store.diffDrawer = null
    else if (store.settingsOpen) store.settingsOpen = false
    else if (store.workspaceView === 'files') store.closeFilePreview()
    else if (store.activeRun) store.stopClaude()
  }
}

onMounted(async () => {
  document.documentElement.dataset.platform = currentPlatform
  window.addEventListener('keydown', shortcuts)
  await store.init()
  applyDisplaySettings(store.settings)
  document.documentElement.lang = store.settings.language
  unlistenDrag = await getCurrentWebviewWindow().onDragDropEvent((event) => {
    if (event.payload.type === 'enter' || event.payload.type === 'over') dragging.value = true
    if (event.payload.type === 'leave') dragging.value = false
    if (event.payload.type === 'drop') {
      dragging.value = false
      window.dispatchEvent(new CustomEvent('claude-desk-drop', {
        detail: { conversationId: store.activeConversationId, paths: event.payload.paths },
      }))
    }
  })
})
onBeforeUnmount(() => { window.removeEventListener('keydown', shortcuts); unlistenDrag?.(); store.eventUnlisten?.() })
</script>

<template>
  <div class="app-shell">
    <AppSidebar v-if="store.projects.length" />
    <Workspace v-if="store.activeProject" />
    <Home v-else />
    <div v-if="dragging && store.activeConversation" class="drop-overlay"><div><span><FileUp :size="26" /></span><strong>{{ t('app.dropTitle') }}</strong><small>{{ t('app.dropSubtitle') }}</small></div></div>
    <div v-if="store.error" class="toast" role="alert"><span>{{ Object.hasOwn(errorTranslations, store.error) ? t(errorTranslations[store.error]) : store.error }}</span><button :aria-label="t('common.close')" :title="t('common.close')" @click="store.error = ''"><X :size="18" /></button></div>
    <DiffDrawer />
    <EnvironmentPanel />
    <SettingsModal />
    <PermissionsModal />
    <ToolPermissionModal />
    <ClaudeQuestionModal />
    <ClaudeElicitationModal />
    <ImageLightbox />
    <ClaudeUnavailableModal />
  </div>
</template>
