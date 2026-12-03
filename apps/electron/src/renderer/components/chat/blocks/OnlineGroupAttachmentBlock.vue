<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'
import { ref, computed, watch, onUnmounted, onMounted, nextTick } from 'vue'
import ImageLightbox from '../media/ImageLightbox.vue'
import type { ChatMessageBlock } from '../types'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'online_group_attachment' }>
}>()

const downloading = ref(false)
const error = ref('')
const imageRoot=ref<HTMLElement|null>(null)
let imageObserver:IntersectionObserver|null=null
let imageVisible=false
const imageUrl = ref('')
const imageLoading = ref(false)
const imageError = ref('')
const lightboxOpen = ref(false)
const lightboxRef = ref<InstanceType<typeof ImageLightbox> | null>(null)
const isImage = computed(()=>/^image\/(png|jpeg|webp|gif|avif|bmp|svg\+xml)$/i.test(props.block.attachment.mimeType))
const gallery = computed(()=>[{url:imageUrl.value,messageIndex:0,blockIndex:0,partIndex:0}])
let imageVersion = 0
let ownedUrl = ''
function revokeImage() { if(ownedUrl) URL.revokeObjectURL(ownedUrl); ownedUrl='' }
async function loadImage() {
  const version=++imageVersion
  imageLoading.value=true;imageError.value=''
  try {
    if(props.block.previewUrl) { imageUrl.value=props.block.previewUrl; return }
    const data=await window.electronAPI!.readOnlineGroupAttachment(props.block.groupId,props.block.attachment.id)
    if(version!==imageVersion) return
    if(!/^image\//i.test(data.mimeType)) throw new Error('Invalid image content type')
    const binary=atob(data.dataBase64)
    const bytes=Uint8Array.from(binary,char=>char.charCodeAt(0))
    revokeImage();ownedUrl=URL.createObjectURL(new Blob([bytes],{type:data.mimeType}));imageUrl.value=ownedUrl
  } catch(caught) { if(version===imageVersion) imageError.value=caught instanceof Error?caught.message:String(caught) }
  finally { if(version===imageVersion) imageLoading.value=false }
}
watch(()=>[props.block.groupId,props.block.attachment.id,props.block.previewUrl],()=>{
  ++imageVersion;revokeImage();imageUrl.value='';lightboxOpen.value=false
  if(isImage.value && (imageVisible || props.block.previewUrl)) void loadImage()
},{immediate:true})
onMounted(()=>{
  if(!imageRoot.value || !isImage.value) return
  imageObserver=new IntersectionObserver(entries=>{
    if(entries.some(entry=>entry.isIntersecting)) {
      imageVisible=true;imageObserver?.disconnect()
      if(!imageUrl.value) void loadImage()
    }
  },{root:imageRoot.value.closest('.chat-messages'),rootMargin:'240px'})
  imageObserver.observe(imageRoot.value)
})
onUnmounted(()=>{++imageVersion;imageObserver?.disconnect();revokeImage()})
async function previewImage() { lightboxOpen.value=true;await nextTick();lightboxRef.value?.open(0,0,0) }


function formatSize (bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function download (): Promise<void> {
  if (downloading.value || !window.electronAPI?.readOnlineGroupAttachment) return
  downloading.value = true
  error.value = ''
  try {
    const data = await window.electronAPI.readOnlineGroupAttachment(props.block.groupId, props.block.attachment.id)
    const binary = atob(data.dataBase64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    const url = URL.createObjectURL(new Blob([bytes], { type: data.mimeType }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = data.name
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    downloading.value = false
  }
}
</script>

<template>
  <div ref="imageRoot" class="online-attachment-block">
    <UiButton v-if="isImage && imageUrl && !imageError" variant="ghost" size="row" class="online-image-preview" :aria-label="$t('onlineGroups.imagePreview')" @click="previewImage">
      <img :src="imageUrl" :alt="block.attachment.name" @error="imageError=$t('onlineGroups.imageLoadFailed')" />
    </UiButton>
    <span v-if="isImage && imageLoading" role="status">{{ $t('onlineGroups.downloading') }}</span>
    <UiButton v-if="isImage && imageError" variant="ghost" size="row" :title="imageError" @click="loadImage">{{ $t('onlineGroups.imageLoadFailed') }}</UiButton>
    <Teleport to="body"><ImageLightbox v-if="lightboxOpen" ref="lightboxRef" :images="gallery" @close="lightboxOpen=false" /></Teleport>
    <UiButton variant="ghost" size="row" class="online-attachment-card" type="button" :disabled="downloading" @click="download">
      <span class="online-attachment-icon" aria-hidden="true"><UiIcon name="paperclip" /></span>
      <span class="online-attachment-copy">
        <strong>{{ block.attachment.name }}</strong>
        <small>{{ formatSize(block.attachment.size) }} · {{ downloading ? $t('onlineGroups.downloading') : $t('onlineGroups.download') }}</small>
      </span>
    </UiButton>
    <p v-if="error" class="online-attachment-error">{{ error }}</p>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.online-image-preview {padding:0;overflow:hidden;border-radius:var(--ui-radius-panel);max-width:min(100%,360px);}
.online-image-preview img {display:block;max-width:100%;max-height:280px;object-fit:contain;}
.online-attachment-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.online-attachment-card {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  max-width: 360px;
  padding: 9px 11px;
  @apply cursor-pointer;
}
.online-attachment-card:disabled {
  opacity: 0.65;
  cursor: wait;
}
.online-attachment-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-muted)];
}
.online-attachment-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.online-attachment-copy strong {
  overflow: hidden;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.online-attachment-copy small {
  @apply text-(--app-text-faint) text-ui-caption;
}
.online-attachment-error {
  margin: 0;
  @apply text-(--app-danger) text-ui-caption;
}
</style>
