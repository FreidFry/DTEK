import { createApp } from 'vue'
import App from './App.vue'
import { markPlatform } from './platform'

markPlatform()

createApp(App).mount('#app')
