<script setup lang="ts">
import { shallowRef } from 'vue'
import type { MarkdownDiagram } from '../markdown'
import type { ImageSelection } from '../media/image-gallery'
import MarkdownBody from './MarkdownBody.vue'
import MermaidDiagram from '../media/MermaidDiagram.vue'

defineProps<{ text: string; streaming: boolean; mentionNames?: readonly string[] }>()
const emit = defineEmits<{
  (e: 'openPreview', code: string): void
  (e: 'openImageGroup', selection: ImageSelection): void
}>()
const diagrams = shallowRef<MarkdownDiagram[]>([])
</script>

<template>
  <div class="message-text-group">
    <MarkdownBody
      class="message-text"
      :text="text"
      :streaming="streaming"
      :mention-names="mentionNames"
      diagrams
      group-images
      @open-image-group="emit('openImageGroup', $event)"
      @diagrams="diagrams = $event"
    />
    <!-- The parser supplies the actual position, even inside a list or
         quote. Vue keeps the same diagram instance as the answer grows. -->
    <Teleport v-for="(diagram, index) in diagrams" :key="index" :to="diagram.target">
      <MermaidDiagram
        class="message-mermaid-card"
        :code="diagram.code"
        previewable
        @open-preview="emit('openPreview', diagram.code)"
      />
    </Teleport>
  </div>
</template>
