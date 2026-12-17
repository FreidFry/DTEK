import { createApp } from 'vue'
import Settings from './Settings.vue'
import { markPlatform } from './platform'

markPlatform()

createApp(Settings).mount('#app')
