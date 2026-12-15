<script setup lang="ts">
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import { ref, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'

const { t, locale } = useI18n()

const skills = ref<SkillInfo[]>([])
const expandedSkillId = ref<string | null>(null)
const loading = ref(false)

async function loadSkills () {
  if (!window.electronAPI) return
  loading.value = true
  try {
    skills.value = await window.electronAPI.listSkills() as SkillInfo[]
  } finally {
    loading.value = false
  }
}

async function importSkill () {
  if (!window.electronAPI) return
  const result = await window.electronAPI.importSkills()
  if (result) {
    await loadSkills()
  }
}

async function deleteSkill (id: string) {
  if (!window.electronAPI) return
  await window.electronAPI.deleteSkill(id)
  if (expandedSkillId.value === id) expandedSkillId.value = null
  await loadSkills()
}

function toggleExpand (id: string) {
  expandedSkillId.value = expandedSkillId.value === id ? null : id
}

function formatDate (ts: string | number) {
  return new Date(ts).toLocaleDateString(locale.value, {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  })
}

function formatFileSize (bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function getTotalSize (skill: SkillInfo): number {
  return skill.files.reduce((sum, f) => sum + f.size, 0)
}

function getFileTypeSummary (skill: SkillInfo): string {
  const types: Record<string, number> = {}
  for (const f of skill.files) {
    types[f.type] = (types[f.type] || 0) + 1
  }
  const labels: Record<string, string> = {
    markdown: t('settings.skills.fileTypes.markdown'),
    script: t('settings.skills.fileTypes.script'),
    config: t('settings.skills.fileTypes.config'),
    code: t('settings.skills.fileTypes.code'),
    other: t('settings.skills.fileTypes.other')
  }
  return Object.entries(types)
    .map(([type, count]) => `${labels[type] || type} ${count}`)
    .join(t('settings.skills.listDelimiter'))
}

function formatToolList (tools: string[]): string {
  return tools.join(t('settings.skills.listDelimiter'))
}

onMounted(loadSkills)
</script>

<template>
  <div class="sm-root">
    <div class="sm-header">
      <div>
        <h3 class="sm-title">{{ $t('settings.skills.title') }}</h3>
        <p class="sm-desc">{{ $t('settings.skills.description') }}</p>
      </div>
      <UiButton variant="secondary" size="sm" class="sm-import" @click="importSkill"><UiIcon name="arrow-down-to-line" /> {{ $t('settings.skills.importAction') }}</UiButton>
    </div>

    <div class="sm-separator" />

    <div v-if="loading" class="sm-empty">{{ $t('settings.skills.loading') }}</div>

    <div v-else-if="skills.length === 0" class="sm-empty">
      <p>{{ $t('settings.skills.emptyTitle') }}</p>
      <p class="sm-empty-hint">{{ $t('settings.skills.emptyHint') }}</p>
    </div>

    <div v-else class="sm-list">
      <div
        v-for="skill in skills"
        :key="skill.id"
        class="sm-item"
      >
        <div class="sm-item-row" @click="toggleExpand(skill.id)">
          <div class="sm-item-info">
            <span class="sm-item-name">{{ skill.name }}</span>
            <span v-if="skill.description && expandedSkillId !== skill.id" class="sm-item-brief">{{ skill.description }}</span>
            <span class="sm-item-meta">
              {{ formatDate(skill.createdAt) }}
              <template v-if="skill.fileCount > 0"> · {{ $t('settings.skills.fileCount', { count: skill.fileCount }) }}</template>
              <template v-if="skill.tools.length > 0"> · {{ $t('settings.skills.toolCount', { count: skill.tools.length }) }}</template>
            </span>
          </div>
          <div class="sm-item-actions">
            <UiButton variant="secondary" size="sm" class="sm-del" @click.stop="deleteSkill(skill.id)" :title="$t('settings.skills.deleteTitle')">×</UiButton>
            <span class="sm-arrow">{{ expandedSkillId === skill.id ? '▾' : '▸' }}</span>
          </div>
        </div>
        <div v-if="expandedSkillId === skill.id" class="sm-item-detail">
          <div v-if="skill.description" class="sm-item-desc-inner">{{ skill.description }}</div>

          <!-- Stats overview -->
          <div class="sm-stats">
            <div class="sm-stat-row">
              <span class="sm-stat-label"><UiIcon name="folder" /> {{ $t('settings.skills.statsFiles') }}</span>
              <span class="sm-stat-value">{{ $t('settings.skills.statsFileValue', { count: skill.fileCount, size: formatFileSize(getTotalSize(skill)) }) }}</span>
            </div>
            <div v-if="skill.fileCount > 0" class="sm-stat-row">
              <span class="sm-stat-label"><UiIcon name="document" /> {{ $t('settings.skills.statsComposition') }}</span>
              <span class="sm-stat-value">{{ getFileTypeSummary(skill) }}</span>
            </div>
            <div v-if="skill.tools.length > 0" class="sm-stat-row">
              <span class="sm-stat-label"><UiIcon name="wrench" /> {{ $t('settings.skills.statsProvidedTools') }}</span>
              <span class="sm-stat-value">{{ formatToolList(skill.tools) }}</span>
            </div>
            <div v-if="skill.scripts.length > 0" class="sm-stat-row">
              <span class="sm-stat-label"><UiIcon name="zap" /> {{ $t('settings.skills.statsExecutableScripts') }}</span>
              <span class="sm-stat-value">{{ $t('settings.skills.scriptCount', { count: skill.scripts.length }) }}</span>
            </div>
          </div>

          <!-- Scripts list -->
          <div v-if="skill.scripts.length > 0" class="sm-scripts">
            <div v-for="script in skill.scripts" :key="script.relativePath" class="sm-script-item">
              <span class="sm-script-lang">{{ script.language }}</span>
              <span class="sm-script-path">{{ script.relativePath }}</span>
            </div>
          </div>

          <!-- File list -->
          <div v-if="skill.fileCount > 0" class="sm-files">
            <div class="sm-files-title">{{ $t('settings.skills.fileList') }}</div>
            <div class="sm-files-scroll">
              <div v-for="file in skill.files" :key="file.relativePath" class="sm-file-item">
                <span class="sm-file-path">{{ file.relativePath }}</span>
                <span class="sm-file-size">{{ formatFileSize(file.size) }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.sm-root {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 20px 24px;
  overflow-y: auto;
  @apply text-foreground;
}

.sm-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.sm-title {
  margin: 0 0 4px;
  @apply text-ui-title font-semibold text-(--app-text-strong);
}

.sm-desc {
  margin: 0;
  @apply text-ui-caption text-muted-foreground;
}

.sm-import {
  flex-shrink: 0;
  @apply cursor-pointer;
}

.sm-separator {
  height: 1px;
  @apply [background:var(--app-border)];
  margin: 16px 0;
}

.sm-empty {
  @apply text-center;
  padding: 40px 20px;
  @apply text-muted-foreground text-ui-caption;
}
.sm-empty-hint {
  @apply text-ui-caption text-(--app-text-faint);
  margin-top: 6px;
}

.sm-list {
  display: flex;
  flex-direction: column;
}

.sm-item {
  border-bottom: 1px solid var(--app-border);
  overflow-wrap: anywhere;
}
.sm-item:last-child { border-bottom: none; }

.sm-item-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 0;
  @apply cursor-pointer;
  user-select: none;
}

.sm-item-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow: hidden;
}

.sm-item-name {
  @apply text-ui-caption font-medium text-foreground;
}

.sm-item-brief {
  @apply text-ui-caption text-(--app-text-soft);
  line-height: 1.3;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.sm-item-meta {
  @apply text-ui-caption text-(--app-text-faint);
}

.sm-item-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sm-del {
  @apply cursor-pointer;
}
.sm-del:hover { color: var(--app-danger, #ef4444); }

.sm-arrow {
  @apply text-(--app-text-faint) text-ui-caption;
}

.sm-item-detail {
  padding: 0 0 12px;
}

.sm-item-desc-inner {
  @apply text-ui-caption text-(--app-text-soft);
  line-height: 1.4;
  margin-bottom: 8px;
}

.sm-stats {
  @apply [background:var(--app-panel-muted)] rounded-sm;
  padding: 10px 14px;
  margin-bottom: 10px;
}

.sm-stat-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  @apply text-ui-caption;
}

.sm-stat-label {
  @apply text-muted-foreground;
  min-width: 90px;
  flex-shrink: 0;
}

.sm-stat-value {
  @apply text-foreground;
}

.sm-scripts {
  margin-bottom: 10px;
}

.sm-script-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
  @apply text-ui-caption;
}

.sm-script-lang {
  @apply [background:var(--app-accent)] text-[#fff] rounded-[var(--ui-radius-xs)];
  padding: 1px 6px;
  @apply text-ui-caption font-medium;
}

.sm-script-path {
  @apply text-(--app-text-soft);
  font-family: 'SF Mono', 'Menlo', monospace;
}

.sm-files {
  border-top: 1px solid var(--app-border);
  padding-top: 8px;
}

.sm-files-title {
  @apply text-ui-caption text-muted-foreground;
  margin-bottom: 6px;
}

.sm-files-scroll {
  max-height: 200px;
  overflow-y: auto;
}

.sm-file-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 3px 0;
  @apply text-ui-caption;
}

.sm-file-path {
  @apply text-(--app-text-soft);
  font-family: 'SF Mono', 'Menlo', monospace;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.sm-file-size {
  @apply text-(--app-text-faint);
  flex-shrink: 0;
  margin-left: 8px;
}
</style>
