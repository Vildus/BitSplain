<script setup lang="ts">
import ZipFilesPanel from '@/components/panels/ZipFilesPanel.vue'
import SevenzFilesPanel from '@/components/panels/SevenzFilesPanel.vue'
import { useFileStore } from '@/stores/file-store'

const fileStore = useFileStore()
</script>

<template>
  <!-- The Files tab: zip shows its central-directory listing, 7z its own. -->
  <SevenzFilesPanel v-if="fileStore.is7z" />
  <ZipFilesPanel v-else />
</template>
