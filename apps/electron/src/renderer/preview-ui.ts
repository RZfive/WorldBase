import { createApp } from 'vue'
import '../style.css'
import ComponentCatalog from './components/ui/catalog/ComponentCatalog.vue'
import { applyThemePreference } from './utils/theme'
applyThemePreference('system')
createApp(ComponentCatalog).mount('#app')
