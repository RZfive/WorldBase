import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const quickGenerate = await readFile(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasQuickGenerate.vue', import.meta.url), 'utf8')
const workbench = await readFile(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasWorkbench.vue', import.meta.url), 'utf8')

test('quick generation scopes editable voice IDs to each provider model', () => {
  assert.match(quickGenerate, /const audioVoiceValues = reactive<Record<string, StudioSpeechVoice>>\(\{\}\)/)
  assert.match(quickGenerate, /audioVoiceValues\[option\.value\] \?\? defaultStudioSpeechVoice\(option\.model, option\.audioAdapter\)/)
  assert.match(quickGenerate, /<input v-model="voice" maxlength="128" :placeholder="audioVoicePlaceholder">/)
  assert.doesNotMatch(quickGenerate, /kind\.value === 'audio' && !voice\.value\.trim\(\)/)
  assert.doesNotMatch(quickGenerate, /v-for="option in STUDIO_SPEECH_VOICES"/)
})

test('workbench retains a separate voice for every model selected in an audio form', () => {
  assert.match(workbench, /voices: Record<string, StudioSpeechVoice>/)
  assert.match(workbench, /function changeAudioModel \(event: Event\)/)
  assert.match(workbench, /form\.voices\[form\.model\] = form\.voice/)
  assert.match(workbench, /form\.voice = form\.voices\[modelValue\] \?\? defaultStudioSpeechVoice\(option\?\.model, option\?\.audioAdapter\)/)
  assert.match(workbench, /<select :value="audioForm\.model" required @change="changeAudioModel">/)
  assert.match(workbench, /<input v-model="audioForm\.voice" maxlength="128" :placeholder=/)
  assert.doesNotMatch(workbench, /!audioForm\.voice\.trim\(\)/)
  assert.doesNotMatch(workbench, /v-for="voice in STUDIO_SPEECH_VOICES"/)
})
