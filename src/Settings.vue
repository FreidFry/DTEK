<script setup lang="ts">
import { onMounted, ref } from 'vue'

defineOptions({ name: 'SettingsPage' })

const scheduleEnabled = ref(false)
const saved = ref(false)

function apiCall<T>(fn: (callback: (value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    fn((value) => {
      const error = chrome.runtime.lastError
      if (error) reject(new Error(error.message))
      else resolve(value)
    })
  })
}

async function setScheduleEnabled(value: boolean) {
  scheduleEnabled.value = value
  await apiCall<void>((done) => chrome.storage.local.set({ scheduleEnabled: value }, done))
  saved.value = true
  window.setTimeout(() => (saved.value = false), 1600)
}

onMounted(async () => {
  const stored = await apiCall<{ scheduleEnabled?: boolean }>((done) =>
    chrome.storage.local.get({ scheduleEnabled: false }, done),
  )
  scheduleEnabled.value = stored.scheduleEnabled === true
})
</script>

<template>
  <main class="settings-shell">
    <header>
      <img class="brand" src="/icons/Electric Bolt Power Icon.png" alt="" />
      <div>
        <h1>Настройки DTEK Адрес</h1>
        <p>Параметры панели расширения</p>
      </div>
    </header>

    <section>
      <div>
        <h2>График отключений</h2>
        <p>Показывать сохранённый и актуальный график в панели расширения.</p>
      </div>
      <label class="switch">
        <input
          type="checkbox"
          :checked="scheduleEnabled"
          @change="setScheduleEnabled(($event.target as HTMLInputElement).checked)"
        />
        <i></i>
      </label>
    </section>

    <p v-if="saved" class="saved">Настройка сохранена</p>
  </main>
</template>

<style>
:root { color: #17213c; background: #eef2f4; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; }
.settings-shell { width: min(680px, calc(100% - 32px)); margin: 48px auto; }
header { display: flex; align-items: center; gap: 14px; margin-bottom: 22px; }
.brand { width: 46px; height: 46px; border-radius: 13px; object-fit: cover; box-shadow: 0 6px 18px #11152838; }
h1 { margin: 0; font-size: 22px; }
header p { margin: 4px 0 0; color: #748088; font-size: 13px; }
section { display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 22px; border: 1px solid #d8e0e4; border-radius: 14px; background: #fff; box-shadow: 0 3px 14px #17213c0a; }
h2 { margin: 0; font-size: 16px; }
section p { margin: 6px 0 0; color: #6f7c84; font-size: 13px; }
.switch { position: relative; cursor: pointer; }
.switch input { position: absolute; opacity: 0; }
.switch i { position: relative; display: block; width: 48px; height: 28px; border-radius: 20px; background: #b9c3c8; transition: .2s; }
.switch i::after { position: absolute; top: 4px; left: 4px; width: 20px; height: 20px; border-radius: 50%; background: #fff; box-shadow: 0 1px 4px #0003; content: ""; transition: .2s; }
.switch input:checked + i { background: #078ccd; }
.switch input:checked + i::after { transform: translateX(20px); }
.saved { margin: 12px 4px; color: #198754; font-size: 12px; font-weight: 700; }
@media (max-width: 520px) {
  .settings-shell { width: calc(100% - 24px); margin: 20px auto; }
  h1 { font-size: 20px; }
  section { padding: 16px; gap: 16px; }
  section p { font-size: 14px; }
  .saved { font-size: 14px; }
}
</style>
