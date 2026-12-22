import { createApp } from 'vue'
import '../../style.css'
import { applyThemePreference } from '../utils/theme'
import DesktopPanel from './DesktopPanel.vue'

applyThemePreference('system')
createApp(DesktopPanel).mount('#app')
