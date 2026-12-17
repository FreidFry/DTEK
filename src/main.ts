import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { markPlatform } from './platform'

markPlatform()

const app = createApp(App)

app.use(createPinia())

app.mount('#app')
