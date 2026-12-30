import { createApp } from 'vue'
import '../../style.css'
import { initializeAppearance } from '../utils/theme'
import DesktopPanel from './DesktopPanel.vue'

initializeAppearance()
createApp(DesktopPanel).mount('#app')
