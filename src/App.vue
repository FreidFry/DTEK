<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { DEFAULT_REGION, regionByKey, shutdownsPatterns, type Region } from './regions'

type Address = {
  id: string
  label: string
  // Regional DTEK site key; missing on addresses saved before 1.2 (Dnipro).
  region?: string
  city: string
  street: string
  house: string
  createdAt: number
  updatedAt: number
}

type Settings = {
  addresses: Address[]
  activeAddressId: string | null
  autoFill: boolean
  scheduleEnabled: boolean
  pendingCapture?: { targetId: string | null; startedAt: number } | null
}

type HourStatuses = Record<string, string>

type RawPreset = {
  days?: Record<string, string>
  sch_names?: Record<string, string>
  data?: Record<string, Record<string, HourStatuses>>
  updateFact?: string
}

type RawFact = {
  data?: Record<string, Record<string, HourStatuses>>
  today?: number | string
  update?: string
}

type AddressScheduleRecord = {
  sub_type?: string
  start_date?: string
  end_date?: string
  sub_type_reason?: string[]
}

type AddressAjaxResponse = {
  result?: boolean
  data?: Record<string, AddressScheduleRecord>
  updateTimestamp?: string
}

// Raw per-address data. "Today"/"tomorrow" are derived at display time.
type ScheduleEntry = {
  format: 2
  addressId: string
  source: 'page' | 'page-request' | 'direct'
  groups: string[]
  groupNames: Record<string, string>
  // group → weekday (1–7) → hour (1–24) → status
  preset: Record<string, Record<string, HourStatuses>>
  // day start timestamp → group → hour → status
  fact: { today: number | string | null; data: Record<string, Record<string, HourStatuses>> }
  status: string
  statusFrom: string
  statusTo: string
  updatedAt: string
  checkedAt: number
}

type ScheduleGroupView = {
  key: string
  name: string
  today: string[]
  tomorrow: string[]
  now: NowSummary
}

const DEFAULTS: Settings = {
  addresses: [],
  activeAddressId: null,
  autoFill: true,
  scheduleEnabled: false,
}
const regionOf = (address: Address | undefined) => regionByKey(address?.region)
const MIN_REQUEST_INTERVAL = 15 * 60 * 1000
const settings = ref<Settings>({ ...DEFAULTS })
const busy = ref(false)
const message = ref('')
const schedule = ref<ScheduleEntry | null>(null)
const scheduleLoading = ref(false)
const scheduleError = ref('')
// Firefox treats MV3 host_permissions as optional: on Android the user may never
// have seen an install prompt for them, and without them the popup's own DTEK
// requests fail with a CORS error.
const hostOrigins = chrome.runtime.getManifest().host_permissions ?? []
const hostAccess = ref(true)

async function checkHostAccess() {
  if (!chrome.permissions?.contains || !hostOrigins.length) return
  hostAccess.value = await apiCall<boolean>((done) =>
    chrome.permissions.contains({ origins: hostOrigins }, done),
  ).catch(() => true)
}

async function requestHostAccess() {
  try {
    const granted = await apiCall<boolean>((done) =>
      chrome.permissions.request({ origins: hostOrigins }, done),
    )
    hostAccess.value = granted
    if (granted && activeAddress.value && settings.value.scheduleEnabled) {
      void loadSchedule(activeAddress.value, true)
    } else if (!granted) {
      message.value = 'Без доступа к сайтам DTEK график можно обновить только со страницы DTEK'
    }
  } catch {
    message.value = 'Не удалось запросить доступ к сайтам DTEK'
  }
}
const now = ref(Date.now())
// Result of the last successful check made by this popup.
const lastCheck = ref<'changed' | 'same' | null>(null)
let scheduleRequestId = 0
let clockTimer: number | undefined
let minuteTimer: number | undefined

const activeAddress = computed(() =>
  settings.value.addresses.find((item) => item.id === settings.value.activeAddressId),
)

function isValidAddress(address: Address) {
  const valid = (value: unknown) =>
    typeof value === 'string' && value.trim() !== '' && !/^(undefined|null)$/i.test(value.trim())
  return valid(address.city) && valid(address.street) && valid(address.house)
}

function isScheduleEntry(value: unknown): value is ScheduleEntry {
  return Boolean(value) && typeof value === 'object' && (value as { format?: unknown }).format === 2
}

function apiCall<T>(fn: (callback: (value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    fn((value) => {
      const error = chrome.runtime.lastError
      if (error) reject(new Error(error.message))
      else resolve(value)
    })
  })
}

async function loadSettings() {
  const stored = await apiCall<Record<string, unknown>>((done) => chrome.storage.local.get(DEFAULTS, done))
  settings.value = {
    addresses: Array.isArray(stored.addresses) ? (stored.addresses as Address[]) : [],
    activeAddressId:
      typeof stored.activeAddressId === 'string' ? stored.activeAddressId : null,
    autoFill: stored.autoFill !== false,
    scheduleEnabled: stored.scheduleEnabled === true,
    pendingCapture: (stored.pendingCapture as Settings['pendingCapture']) ?? null,
  }
}

async function save(patch: Partial<Settings>) {
  // Values read from settings.value are Vue reactive proxies. Firefox's
  // storage.local.set structured-clones its argument and rejects proxies
  // (DataCloneError), so store a plain copy.
  const plain = JSON.parse(JSON.stringify(patch)) as Partial<Settings>
  await apiCall<void>((done) => chrome.storage.local.set(plain, done))
  settings.value = { ...settings.value, ...plain }
}

// region: only a tab of that regional site; otherwise any DTEK outage page.
async function currentTab(region?: Region) {
  const patterns = shutdownsPatterns(region)
  const activeTabs = await apiCall<chrome.tabs.Tab[]>((done) =>
    chrome.tabs.query({ active: true, currentWindow: true }, done),
  )
  const activeDtekTab = activeTabs.find((tab) =>
    patterns.some((pattern) => {
      const prefix = pattern.replace('*', '')
      return tab.url?.startsWith(prefix)
    }),
  )
  if (activeDtekTab) return activeDtekTab

  // If Firefox reports the popup itself as active, fall back to the most
  // recently used DTEK tab.
  const dtekTabs = await apiCall<chrome.tabs.Tab[]>((done) =>
    chrome.tabs.query({ url: patterns }, done),
  )
  return dtekTabs.sort((left, right) => (right.lastAccessed ?? 0) - (left.lastAccessed ?? 0))[0]
}

async function sendToPage(payload: object, region?: Region) {
  const tab = await currentTab(region)
  if (!tab?.id) throw new Error('Откройте страницу отключений DTEK')
  return apiCall((done) => chrome.tabs.sendMessage(tab.id!, payload, done))
}

async function choose(id: string) {
  await save({ activeAddressId: id })
  message.value = 'Адрес выбран'
  const address = settings.value.addresses.find((item) => item.id === id)
  if (address && settings.value.scheduleEnabled) void loadSchedule(address)
}

async function disableSchedule() {
  await save({ scheduleEnabled: false })
  scheduleRequestId += 1
  scheduleLoading.value = false
}

function openSettings() {
  chrome.runtime.openOptionsPage()
}

async function openDtek(refreshSchedule = true) {
  if (refreshSchedule) {
    await apiCall<void>((done) =>
      chrome.storage.local.set({ scheduleRefreshRequestedAt: Date.now() }, done),
    )
  }
  // Reuse an already open DTEK page: reload it so the content script picks up
  // the refresh request, instead of opening a second tab.
  const region = activeAddress.value ? regionOf(activeAddress.value) : undefined
  const tab = await currentTab(region).catch(() => undefined)
  if (tab?.id != null) {
    await apiCall<void>((done) => chrome.tabs.reload(tab.id!, {}, () => done()))
    await apiCall<chrome.tabs.Tab | undefined>((done) =>
      chrome.tabs.update(tab.id!, { active: true }, done),
    )
    // chrome.windows does not exist on Firefox for Android.
    if (tab.windowId != null && chrome.windows?.update) {
      await apiCall<chrome.windows.Window>((done) =>
        chrome.windows.update(tab.windowId, { focused: true }, done),
      ).catch(() => {})
    }
  } else {
    await apiCall<chrome.tabs.Tab>((done) =>
      chrome.tabs.create({ url: `${(region ?? DEFAULT_REGION).origin}/ua/shutdowns` }, done),
    )
  }
  window.close()
}

function parsePageData<T>(html: string, property: 'preset' | 'fact'): T {
  const marker = new RegExp(`DisconSchedule\\.${property}\\s*=\\s*`)
  const match = marker.exec(html)
  if (!match) throw new Error('DTEK не вернул данные графика')
  const valueStart = match.index + match[0].length
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = valueStart; index < html.length; index += 1) {
    const character = html[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) return JSON.parse(html.slice(valueStart, index + 1)) as T
    }
  }
  throw new Error('DTEK вернул повреждённые данные графика')
}

// ---- Kyiv calendar helpers -------------------------------------------------

const kyivFormatter = (() => {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'Europe/Kyiv' })
  } catch {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'Europe/Kiev' })
  }
})()
const kyivTimeFormatter = (() => {
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'Europe/Kyiv' })
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'Europe/Kiev' })
  }
})()
const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }

function kyivDay(ms: number) {
  const parts = Object.fromEntries(kyivFormatter.formatToParts(ms).map((part) => [part.type, part.value]))
  const year = Number(parts.year)
  const month = Number(parts.month)
  const day = Number(parts.day)
  return {
    year,
    month,
    day,
    key: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAYS[parts.weekday ?? ''] ?? 1,
  }
}

// Current Kyiv time for the "now" marker; follows the 30-second clock tick.
const kyivNow = computed(() => {
  const parts = Object.fromEntries(kyivTimeFormatter.formatToParts(now.value).map((part) => [part.type, part.value]))
  const hour = Number(parts.hour) % 24
  const minute = Number(parts.minute)
  return { hour, minute, label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` }
})

function kyivDayWithOffset(ms: number, offset: number) {
  const base = kyivDay(ms)
  // Noon UTC is 14:00–15:00 in Kyiv, so the calendar date is unambiguous.
  return kyivDay(Date.UTC(base.year, base.month - 1, base.day + offset, 12))
}

// Fact keys are expected to be the day start as unix seconds; milliseconds
// and ISO dates are accepted as well.
function factDayKey(key: string) {
  if (/^\d{4}-\d{2}-\d{2}/.test(key)) return key.slice(0, 10)
  const value = Number(key)
  if (!Number.isFinite(value)) return null
  return kyivDay(value > 1e11 ? value : value * 1000).key
}

function findFactDay(entry: ScheduleEntry, dayKey: string) {
  const data = entry.fact?.data ?? {}
  for (const [key, groups] of Object.entries(data)) {
    if (factDayKey(key) === dayKey) return groups
  }
  return undefined
}

function hourSlots(source: HourStatuses | undefined) {
  return Array.from({ length: 24 }, (_, index) => source?.[String(index + 1)] || 'unknown')
}

function daySlots(entry: ScheduleEntry, group: string, day: ReturnType<typeof kyivDay>) {
  const fromFact = findFactDay(entry, day.key)?.[group]
  if (fromFact && Object.keys(fromFact).length) return hourSlots(fromFact)
  return hourSlots(entry.preset?.[group]?.[String(day.weekday)])
}

const scheduleGroups = computed<ScheduleGroupView[]>(() => {
  const entry = schedule.value
  if (!entry) return []
  const today = kyivDayWithOffset(now.value, 0)
  const tomorrow = kyivDayWithOffset(now.value, 1)
  return entry.groups.map((group) => ({
    key: group,
    name: entry.groupNames?.[group] || group,
    today: daySlots(entry, group, today),
    tomorrow: daySlots(entry, group, tomorrow),
  })).map((view) => ({ ...view, now: nowSummary(view.today, view.tomorrow) }))
})

// Data counts as current only if DTEK confirmed it less than 15 minutes ago.
// A failed check or an older confirmation marks it as outdated.
const freshness = computed<'checking' | 'fresh' | 'stale' | null>(() => {
  const entry = schedule.value
  if (!entry) return null
  if (scheduleLoading.value) return 'checking'
  if (scheduleError.value) return 'stale'
  return now.value - entry.checkedAt < MIN_REQUEST_INTERVAL ? 'fresh' : 'stale'
})

function sameScheduleData(left: ScheduleEntry | null, right: ScheduleEntry) {
  if (!left) return false
  const strip = (entry: ScheduleEntry) => ({ ...entry, checkedAt: 0, source: '' })
  return JSON.stringify(strip(left)) === JSON.stringify(strip(right))
}

const checkedAgo = computed(() => {
  const checkedAt = schedule.value?.checkedAt
  if (!checkedAt) return ''
  const minutes = Math.max(0, Math.floor((now.value - checkedAt) / 60000))
  if (minutes < 1) return 'только что'
  if (minutes < 60) return `${minutes} мин назад`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ч назад`
  return `${Math.floor(hours / 24)} дн назад`
})

// ---- Schedule loading ------------------------------------------------------

function findHouseRecord(data: Record<string, AddressScheduleRecord>, house: string) {
  const normalize = (value: string) => value.trim().toLocaleLowerCase('uk-UA')
  return (
    data[house] ||
    Object.entries(data).find(([candidate]) => normalize(candidate) === normalize(house))?.[1]
  )
}

function buildEntry(
  address: Address,
  record: AddressScheduleRecord,
  answer: AddressAjaxResponse,
  preset: RawPreset,
  fact: RawFact,
): ScheduleEntry {
  const groups = record.sub_type_reason ?? []
  const factData: ScheduleEntry['fact']['data'] = {}
  for (const [day, dayGroups] of Object.entries(fact.data ?? {})) {
    const picked: Record<string, HourStatuses> = {}
    for (const group of groups) if (dayGroups?.[group]) picked[group] = dayGroups[group]
    factData[day] = picked
  }
  return {
    format: 2,
    addressId: address.id,
    source: 'direct',
    groups,
    groupNames: Object.fromEntries(groups.map((group) => [group, preset.sch_names?.[group] || group])),
    preset: Object.fromEntries(groups.map((group) => [group, preset.data?.[group] ?? {}])),
    fact: { today: fact.today ?? null, data: factData },
    status: record.sub_type || '',
    statusFrom: record.start_date || '',
    statusTo: record.end_date || '',
    updatedAt: fact.update || preset.updateFact || answer.updateTimestamp || '',
    checkedAt: Date.now(),
  }
}

async function readScheduleCache() {
  const stored = await apiCall<Record<string, unknown>>((done) =>
    chrome.storage.local.get({ scheduleCache: {} }, done),
  )
  return (stored.scheduleCache as Record<string, unknown> | undefined) ?? {}
}

async function writeScheduleEntry(entry: ScheduleEntry) {
  // Re-read right before writing: the content script may have stored entries
  // for other addresses in the meantime.
  const cache = await readScheduleCache()
  const scheduleCache = { ...cache, [entry.addressId]: entry }
  await apiCall<void>((done) => chrome.storage.local.set({ scheduleCache }, done))
}

async function removeScheduleEntry(addressId: string) {
  const cache = await readScheduleCache()
  if (!(addressId in cache)) return
  const scheduleCache = { ...cache }
  delete scheduleCache[addressId]
  await apiCall<void>((done) => chrome.storage.local.set({ scheduleCache }, done))
}

async function fetchPageDirect(region: Region) {
  const pageResponse = await fetch(`${region.origin}/ua/shutdowns`, {
    credentials: 'include',
    cache: 'no-store',
  })
  const html = await pageResponse.text()
  const documentCopy = new DOMParser().parseFromString(html, 'text/html')
  const csrfParam = documentCopy.querySelector('meta[name="csrf-param"]')?.getAttribute('content')
  const csrfToken = documentCopy.querySelector('meta[name="csrf-token"]')?.getAttribute('content')
  if (!pageResponse.ok || !csrfParam || !csrfToken) {
    throw new Error('DTEK временно не разрешил загрузить график')
  }
  return { html, csrfParam, csrfToken }
}

async function fetchAddressDirect(address: Address, csrfParam: string, csrfToken: string) {
  const region = regionOf(address)
  const fieldNames = { city: 'city', street: 'street', house: 'house_num' }
  const body = new URLSearchParams()
  body.set('method', 'getHomeNum')
  region.fields.forEach((kind, index) => {
    body.set(`data[${index}][name]`, fieldNames[kind])
    body.set(`data[${index}][value]`, address[kind])
  })
  body.set(csrfParam, csrfToken)

  const ajaxResponse = await fetch(`${region.origin}/ua/ajax`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    body,
  })
  if (!ajaxResponse.ok) throw new Error('DTEK не ответил на запрос адреса')
  return (await ajaxResponse.json()) as AddressAjaxResponse
}

// force = manual check: request immediately. Otherwise the cached entry is
// reused when it was checked less than 15 minutes ago.
async function loadSchedule(address = activeAddress.value, force = false) {
  if (!address) {
    schedule.value = null
    return
  }
  if (!isValidAddress(address)) {
    schedule.value = null
    scheduleError.value = 'Адрес записан некорректно — перезапишите его кнопкой ↻'
    return
  }

  const requestId = ++scheduleRequestId
  scheduleError.value = ''
  lastCheck.value = null
  const cache = await readScheduleCache()
  if (requestId !== scheduleRequestId) return
  const cached = cache[address.id]
  schedule.value = isScheduleEntry(cached) ? cached : null

  if (!force && schedule.value && Date.now() - schedule.value.checkedAt < MIN_REQUEST_INTERVAL) {
    scheduleLoading.value = false
    return
  }

  scheduleLoading.value = true
  try {
    const page = await fetchPageDirect(regionOf(address))
    const preset = parsePageData<RawPreset>(page.html, 'preset')
    const fact = parsePageData<RawFact>(page.html, 'fact')
    // The house status (current outage, its reason and period) can change
    // without a new schedule version, so it is requested every time.
    const answer = await fetchAddressDirect(address, page.csrfParam, page.csrfToken)
    const record = findHouseRecord(answer.data ?? {}, address.house)
    if (!answer.result || !record) throw new Error('Дом не найден в актуальных данных DTEK')

    const entry = buildEntry(address, record, answer, preset, fact)
    await writeScheduleEntry(entry)
    if (requestId !== scheduleRequestId) return
    lastCheck.value = sameScheduleData(schedule.value, entry) ? 'same' : 'changed'
    schedule.value = entry
    now.value = Date.now()
  } catch (error) {
    if (requestId !== scheduleRequestId) return
    scheduleError.value = error instanceof Error ? error.message : 'Не удалось загрузить график'
  } finally {
    if (requestId === scheduleRequestId) scheduleLoading.value = false
  }
}

function slotClass(status: string) {
  return `slot-${status}`
}

function slotTitle(status: string) {
  const labels: Record<string, string> = {
    yes: 'Свет есть',
    no: 'Света нет',
    maybe: 'Возможно отключение',
    first: 'Нет света первые 30 минут',
    second: 'Нет света вторые 30 минут',
    mfirst: 'Возможно отключение первые 30 минут',
    msecond: 'Возможно отключение вторые 30 минут',
    unknown: 'Нет данных',
  }
  return labels[status] || labels.unknown
}

// ---- "Now" summary ---------------------------------------------------------

type PowerState = 'on' | 'off' | 'maybe' | 'unknown'

// Each hourly status split into its two half-hours.
const HALVES: Record<string, [PowerState, PowerState]> = {
  yes: ['on', 'on'],
  no: ['off', 'off'],
  maybe: ['maybe', 'maybe'],
  first: ['off', 'on'],
  second: ['on', 'off'],
  mfirst: ['maybe', 'on'],
  msecond: ['on', 'maybe'],
}

const STATE_TITLES: Record<PowerState, string> = {
  on: 'Свет есть',
  off: 'Света нет',
  maybe: 'Возможно отключение',
  unknown: 'Нет данных',
}

function changeTitle(from: PowerState, to: PowerState) {
  if (to === 'on') return 'Включение'
  if (to === 'off') return 'Отключение'
  if (to === 'maybe') return from === 'off' ? 'Возможно включение' : 'Возможное отключение'
  return 'Дальше нет данных'
}

function formatDuration(minutes: number) {
  if (minutes < 1) return 'меньше минуты'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (!hours) return `${rest} мин`
  return rest ? `${hours} ч ${rest} мин` : `${hours} ч`
}

function halfLabel(index: number) {
  const minutes = (index % 48) * 30
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${minutes % 60 ? '30' : '00'}`
}

type NowSummary = {
  state: PowerState
  title: string
  // Share of the current period already elapsed, 0–100.
  progress: number
  change: { title: string; at: string; tomorrow: boolean; inText: string } | null
  // Period ends beyond the known schedule (end of tomorrow).
  untilText: string
  showProgress: boolean
}

function nowSummary(today: string[], tomorrow: string[]): NowSummary {
  const timeline = [...today, ...tomorrow].flatMap(
    (status) => HALVES[status] ?? (['unknown', 'unknown'] as const),
  )
  const minuteOfDay = kyivNow.value.hour * 60 + kyivNow.value.minute
  const current = Math.floor(minuteOfDay / 30)
  const state = timeline[current] ?? 'unknown'

  let start = current
  while (start > 0 && timeline[start - 1] === state) start -= 1
  let end = current + 1
  while (end < timeline.length && timeline[end] === state) end += 1

  const periodMinutes = (end - start) * 30
  const progress = Math.min(100, Math.max(0, ((minuteOfDay - start * 30) / periodMinutes) * 100))
  const left = end * 30 - minuteOfDay

  if (end >= timeline.length) {
    return {
      state,
      title: STATE_TITLES[state],
      progress,
      change: null,
      untilText: state === 'unknown' ? '' : 'Без изменений до конца завтрашнего дня',
      showProgress: false,
    }
  }
  return {
    state,
    title: STATE_TITLES[state],
    progress,
    change: {
      title: changeTitle(state, timeline[end]!),
      at: halfLabel(end),
      tomorrow: end >= 48,
      inText: formatDuration(left),
    },
    untilText: '',
    showProgress: state !== 'unknown',
  }
}

// How much an hour column is raised, 1 (at "now") … 0 (2.5 h away or more).
// index counts from today's midnight (tomorrow's hours are 24–47), and the
// distance is measured from the exact current time, so the raised area moves
// smoothly through the day and across midnight instead of jumping.
const LIFT_RANGE_HOURS = 2.5
function cellLift(index: number) {
  const nowHours = kyivNow.value.hour + kyivNow.value.minute / 60
  const distance = Math.abs(index + 0.5 - nowHours)
  return Math.max(0, 1 - distance / LIFT_RANGE_HOURS).toFixed(3)
}

function hourStart(index: number) {
  return String(index).padStart(2, '0')
}

function hourLabel(index: number) {
  const hour = (value: number) => String(value).padStart(2, '0')
  return `${hour(index)}–${hour(index + 1)}`
}

async function fill(id = settings.value.activeAddressId) {
  if (!id) return
  const selectedAddress = settings.value.addresses.find((item) => item.id === id)
  if (!selectedAddress || !isValidAddress(selectedAddress)) {
    message.value = 'Адрес записан некорректно — перезапишите его кнопкой ↻'
    return
  }
  busy.value = true
  message.value = 'Подставляю адрес…'
  try {
    await save({ activeAddressId: id, pendingCapture: null })
    await sendToPage({ type: 'DTEK_FILL_ADDRESS', addressId: id }, regionOf(selectedAddress))
    message.value = 'Готово'
  } catch (error) {
    message.value = error instanceof Error ? error.message : 'Не удалось связаться со страницей'
  } finally {
    busy.value = false
  }
}

async function beginCapture(targetId: string | null) {
  const pendingCapture = { targetId, startedAt: Date.now() }
  await save({ pendingCapture })
  try {
    await sendToPage({ type: 'DTEK_BEGIN_CAPTURE', targetId })
    window.close()
  } catch {
    await save({ pendingCapture: null })
    message.value = 'Откройте страницу отключений DTEK и повторите'
  }
}

async function removeAddress(id: string) {
  const addresses = settings.value.addresses.filter((item) => item.id !== id)
  const activeAddressId =
    settings.value.activeAddressId === id ? (addresses[0]?.id ?? null) : settings.value.activeAddressId
  try {
    await save({ addresses, activeAddressId })
  } catch {
    message.value = 'Не удалось удалить адрес'
    return
  }
  await removeScheduleEntry(id).catch(() => {})
  const nextAddress = addresses.find((item) => item.id === activeAddressId)
  if (nextAddress && settings.value.scheduleEnabled) void loadSchedule(nextAddress)
  else schedule.value = null
}

async function toggleAutoFill() {
  await save({ autoFill: !settings.value.autoFill })
}

// Pick up data stored by the content script (or another popup) while open.
function onStorageChanged(changes: Record<string, chrome.storage.StorageChange>, area: string) {
  if (area !== 'local') return
  if (changes.addresses || changes.activeAddressId || changes.scheduleEnabled) {
    void loadSettings().catch(() => {})
  }
  const cacheChange = changes.scheduleCache
  const address = activeAddress.value
  if (!cacheChange || !address) return
  const entry = (cacheChange.newValue as Record<string, unknown> | undefined)?.[address.id]
  if (!isScheduleEntry(entry)) return
  if (schedule.value && entry.checkedAt <= schedule.value.checkedAt) return
  schedule.value = entry
  scheduleError.value = ''
  lastCheck.value = null
  now.value = Date.now()
}

// While the popup stays open, re-check once the data becomes outdated.
// Moves the displayed time exactly when the minute changes (plus a small step
// so the timer never fires a few ms early and shows the old minute).
function scheduleMinuteTick() {
  const delay = 60_000 - (Date.now() % 60_000) + 200
  minuteTimer = window.setTimeout(() => {
    now.value = Date.now()
    scheduleMinuteTick()
  }, delay)
}

function tick() {
  now.value = Date.now()
  const address = activeAddress.value
  if (
    address &&
    settings.value.scheduleEnabled &&
    !scheduleLoading.value &&
    !scheduleError.value &&
    freshness.value === 'stale'
  ) {
    void loadSchedule(address)
  }
}

onMounted(async () => {
  chrome.storage.onChanged.addListener(onStorageChanged)
  clockTimer = window.setInterval(tick, 30 * 1000)
  scheduleMinuteTick()
  void checkHostAccess()
  try {
    await loadSettings()
    if (activeAddress.value && settings.value.scheduleEnabled) void loadSchedule(activeAddress.value)
  } catch {
    message.value = 'Не удалось прочитать настройки'
  }
})

onBeforeUnmount(() => {
  chrome.storage.onChanged.removeListener(onStorageChanged)
  window.clearInterval(clockTimer)
  window.clearTimeout(minuteTimer)
})
</script>

<template>
  <main class="app-shell">
    <header class="app-header">
      <img
        class="brand-mark"
        src="/icons/Electric Bolt Power Icon.png"
        alt=""
        aria-hidden="true"
      />
      <div class="brand-copy">
        <h1>DTEK Адрес</h1>
        <p>Адрес и график отключений в одном окне</p>
      </div>

      <label class="autofill-switch">
        <span>
          <strong>Автоподстановка</strong>
          <small>{{ settings.autoFill ? 'Включена' : 'Выключена' }}</small>
        </span>
        <input type="checkbox" :checked="settings.autoFill" @change="toggleAutoFill" />
        <i aria-hidden="true"></i>
      </label>
    </header>

    <div v-if="!hostAccess" class="access-alert" role="alert">
      <span>Нет доступа к сайтам DTEK: график не обновится без открытой страницы DTEK.</span>
      <button @click="requestHostAccess">Разрешить</button>
    </div>

    <section class="address-panel">
      <div class="section-heading">
        <div>
          <h2>Сохранённые адреса</h2>
          <span v-if="settings.addresses.length">{{ settings.addresses.length }}</span>
        </div>
        <button class="add-address" @click="beginCapture(null)">
          <b aria-hidden="true">+</b> Добавить адрес
        </button>
      </div>

      <div v-if="settings.addresses.length" class="address-strip">
        <article
          v-for="address in settings.addresses"
          :key="address.id"
          class="address-card"
          :class="{ selected: address.id === settings.activeAddressId }"
          @click="choose(address.id)"
        >
          <i class="selection-dot" aria-hidden="true"></i>
          <div class="address-copy">
            <strong>{{ isValidAddress(address) ? address.label : 'Адрес нужно перезаписать' }}</strong>
            <span>{{ address.city }} · {{ regionOf(address).name }}</span>
          </div>
          <div class="card-actions">
            <button title="Перезаписать адрес" @click.stop="beginCapture(address.id)">↻</button>
            <button class="delete" title="Удалить адрес" @click.stop="removeAddress(address.id)">×</button>
          </div>
        </article>
      </div>

      <div v-else class="empty-addresses">
        <span aria-hidden="true">⌖</span>
        <p>Откройте страницу отключений DTEK своего региона и выберите адрес — первый адрес сохранится автоматически.</p>
      </div>
    </section>

    <section v-if="activeAddress && settings.scheduleEnabled" class="schedule-card" aria-label="График отключений">
      <div class="schedule-head">
        <div>
          <span class="eyebrow">График по адресу</span>
          <h2>
            {{ isValidAddress(activeAddress) ? `${activeAddress.street}, ${activeAddress.house}` : 'Неполный адрес' }}
          </h2>
          <p>{{ activeAddress.city }} · {{ regionOf(activeAddress).name }}</p>
        </div>
        <div class="schedule-actions">
          <strong v-if="scheduleGroups.length">{{ scheduleGroups.map((group) => group.name).join(', ') }}</strong>
          <button class="hide-schedule-button" title="Скрыть график" @click="disableSchedule">Скрыть</button>
          <button
            class="refresh-button"
            :class="{ spinning: scheduleLoading }"
            :disabled="scheduleLoading"
            title="Проверить сейчас"
            aria-label="Проверить сейчас"
            @click="loadSchedule(activeAddress, true)"
          >
            <svg class="refresh-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20 12a8 8 0 1 1-2.34-5.66" />
              <path d="M20 4v5h-5" />
            </svg>
          </button>
        </div>
      </div>

      <div v-if="scheduleLoading && !schedule" class="schedule-loading">
        <i></i><i></i><i></i>
      </div>

      <template v-if="schedule && schedule.addressId === activeAddress.id">
        <div v-if="schedule.status" class="status-alert">
          <strong>{{ schedule.status }}</strong>
          <span v-if="schedule.statusFrom || schedule.statusTo">
            {{ schedule.statusFrom }}<template v-if="schedule.statusTo"> — {{ schedule.statusTo }}</template>
          </span>
        </div>

        <div v-for="group in scheduleGroups" :key="group.key" class="schedule-group">
          <div v-if="scheduleGroups.length > 1" class="group-name">{{ group.name }}</div>

          <div class="now-panel" :class="`now-${group.now.state}`">
            <div class="now-clock">
              <strong>{{ kyivNow.label }}</strong>
            </div>
            <div class="now-body">
              <div class="now-line">
                <strong class="now-state"><i aria-hidden="true"></i>{{ group.now.title }}</strong>
                <span v-if="group.now.change" class="now-change">
                  {{ group.now.change.title }}
                  <template v-if="group.now.change.tomorrow">завтра </template>в <b>{{ group.now.change.at }}</b>
                  · через ≈ <b>{{ group.now.change.inText }}</b>
                </span>
                <span v-else-if="group.now.untilText" class="now-change">{{ group.now.untilText }}</span>
              </div>
              <div v-if="group.now.showProgress" class="now-progress" aria-hidden="true"><i :style="{ width: `${group.now.progress}%` }"></i></div>
            </div>
          </div>

          <div
            v-for="day in [
              { key: 'today', title: 'Сегодня', slots: group.today, offset: 0 },
              { key: 'tomorrow', title: 'Завтра', slots: group.tomorrow, offset: 24 },
            ]"
            :key="day.key"
            class="hour-table"
            :class="`hour-table-${day.key}`"
          >
            <strong class="hour-table-title">{{ day.title }}</strong>
            <div class="hour-cols">
              <div
                v-for="(status, index) in day.slots"
                :key="index"
                class="hour-col"
                :class="{ 'is-now': day.offset === 0 && index === kyivNow.hour }"
                :style="{ '--lift': cellLift(day.offset + index) }"
              >
                <span class="hour-label">{{ hourStart(index) }}<small>–{{ hourStart(index + 1) }}</small></span>
                <i
                  class="schedule-cell"
                  :class="slotClass(status)"
                  :title="hourLabel(index) + ' · ' + slotTitle(status)"
                ><b
                    v-if="day.offset === 0 && index === kyivNow.hour"
                    class="now-marker"
                    :style="{ left: `${(kyivNow.minute / 60) * 100}%` }"
                    :title="`Сейчас ≈ ${kyivNow.label} (Киев)`"
                  ></b></i>
              </div>
            </div>
          </div>
        </div>

        <p v-if="!scheduleGroups.length" class="no-group">
          Для этого дома DTEK не указал почасовую очередь.
        </p>

        <div class="schedule-meta">
          <div class="schedule-legend">
            <span><i class="legend-power"></i>Свет есть</span>
            <span><i class="legend-maybe"></i>Возможно</span>
            <span><i class="legend-off"></i>Нет света</span>
          </div>
          <div class="schedule-freshness">
            <span v-if="freshness" class="freshness-badge" :class="`freshness-${freshness}`">
              {{ freshness === 'fresh' ? 'Актуально' : freshness === 'stale' ? 'Устарело' : 'Проверяю…' }}
            </span>
            <small>
              <template v-if="schedule.updatedAt">Обновлено DTEK: {{ schedule.updatedAt }} · </template>Проверено {{ checkedAgo }}<template v-if="freshness === 'fresh' && lastCheck === 'same'"> · без изменений</template><template v-else-if="freshness === 'fresh' && lastCheck === 'changed'"> · данные обновлены</template>
            </small>
            <button class="check-now" :disabled="scheduleLoading" @click="loadSchedule(activeAddress, true)">
              {{ scheduleLoading ? 'Проверяю…' : 'Проверить сейчас' }}
            </button>
          </div>
        </div>
      </template>

      <div v-if="scheduleError" class="schedule-error">
        <span v-if="schedule"><strong>Данные устарели.</strong> Получить актуальный график не удалось. Показаны последние сохранённые данные.</span>
        <span v-else>Получить график не удалось: {{ scheduleError }}</span>
        <button @click="openDtek()">Открыть DTEK и обновить</button>
      </div>
    </section>

    <section v-else-if="activeAddress" class="schedule-placeholder schedule-disabled">
      <span aria-hidden="true">⊘</span>
      <h2>График скрыт</h2>
      <p>Включить его снова можно только в настройках расширения.</p>
      <div class="disabled-actions">
        <button class="dtek-button" @click="openDtek(false)">На DTEK</button>
        <button class="settings-button" @click="openSettings">Открыть настройки</button>
      </div>
    </section>

    <section v-else class="schedule-placeholder">
      <span aria-hidden="true">⌁</span>
      <h2>График появится после сохранения адреса</h2>
      <p>Откройте страницу DTEK и выберите населённый пункт, улицу и дом.</p>
    </section>

    <div class="bottom-actions">
      <button class="primary" :disabled="!activeAddress || busy" @click="fill()">
        <span>{{ busy ? 'Подставляю адрес…' : 'Подставить выбранный адрес' }}</span>
        <b aria-hidden="true">→</b>
      </button>
      <button class="secondary" @click="beginCapture(null)">Записать новый адрес</button>
    </div>

    <p v-if="message" class="message" role="status">{{ message }}</p>
    <footer>Адрес выбирается из подсказок DTEK строго в порядке: город → улица → дом.</footer>
  </main>
</template>
<style>
:root {
  width: 800px;
  height: 600px;
  color: #17213c;
  background: #eef2f4;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-synthesis: none;
}

* { box-sizing: border-box; }
html { width: 800px; height: 600px; margin: 0; overflow: hidden; }
body {
  width: 800px;
  min-width: 800px;
  max-width: 800px;
  height: 600px;
  min-height: 600px;
  max-height: 600px;
  margin: 0;
  overflow: hidden;
}
#app { width: 100%; height: 100%; overflow: hidden; }
button, input { font: inherit; }
button { cursor: pointer; }

.app-shell {
  width: 800px;
  height: 600px;
  max-height: 600px;
  padding: 8px;
  overflow: hidden;
  background:
    radial-gradient(circle at 100% 0, #dff3fb 0, transparent 210px),
    #eef2f4;
}

.app-header {
  display: flex;
  align-items: center;
  gap: 11px;
  min-height: 48px;
  margin-bottom: 6px;
  padding: 0 3px;
}

.brand-mark {
  width: 38px;
  height: 38px;
  flex: 0 0 38px;
  border-radius: 11px;
  object-fit: cover;
  box-shadow: 0 5px 14px #11152835;
}

.brand-copy { min-width: 0; }
.brand-copy h1 { margin: 0; font-size: 17px; line-height: 1.15; }
.brand-copy p { margin: 3px 0 0; color: #6e7b84; font-size: 11px; }

.autofill-switch {
  position: relative;
  display: flex;
  align-items: center;
  gap: 9px;
  margin-left: auto;
  cursor: pointer;
}

.autofill-switch > span { display: grid; gap: 1px; text-align: right; }
.autofill-switch strong { font-size: 11px; }
.autofill-switch small { color: #7d8990; font-size: 9px; }
.autofill-switch input { position: absolute; opacity: 0; }

.autofill-switch i {
  position: relative;
  width: 38px;
  height: 22px;
  border-radius: 20px;
  background: #b9c3c8;
  transition: .2s;
}

.autofill-switch i::after {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: white;
  box-shadow: 0 1px 4px #0003;
  content: "";
  transition: .2s;
}

.autofill-switch input:checked + i { background: #078ccd; }
.autofill-switch input:checked + i::after { transform: translateX(16px); }

.address-panel,
.schedule-card,
.schedule-placeholder {
  border: 1px solid #d8e0e4;
  background: #fff;
  box-shadow: 0 3px 14px #17213c0a;
}

.address-panel {
  margin-bottom: 8px;
  padding: 9px;
  border-radius: 12px;
}

.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 7px;
}

.section-heading > div { display: flex; align-items: center; gap: 6px; }
.section-heading h2 { margin: 0; font-size: 11px; }
.section-heading > div > span {
  min-width: 18px;
  padding: 2px 5px;
  border-radius: 10px;
  background: #e8f5fb;
  color: #087ead;
  text-align: center;
  font-size: 9px;
  font-weight: 700;
}

.add-address {
  padding: 4px 8px;
  border: 0;
  border-radius: 7px;
  background: #edf7fb;
  color: #087eae;
  font-size: 10px;
  font-weight: 650;
}

.add-address:hover { background: #def1f8; }
.add-address b { margin-right: 3px; font-size: 14px; }

.address-strip {
  display: flex;
  gap: 7px;
  padding-bottom: 2px;
  overflow-x: auto;
  scrollbar-width: thin;
}

.address-card {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 225px;
  min-width: 225px;
  padding: 8px 9px;
  border: 1px solid #dce3e6;
  border-radius: 9px;
  background: #fbfcfc;
  cursor: pointer;
  transition: .15s;
}

.address-card:hover { border-color: #91cce5; }
.address-card.selected {
  border-color: #078ccd;
  background: #f5fbfe;
  box-shadow: inset 0 0 0 1px #078ccd;
}

.selection-dot {
  width: 10px;
  height: 10px;
  flex: 0 0 10px;
  border: 2px solid #b9c4c9;
  border-radius: 50%;
}

.selected .selection-dot {
  border: 3px solid #d9f1fb;
  background: #078ccd;
  box-shadow: 0 0 0 1px #078ccd;
}

.address-copy { min-width: 0; flex: 1; display: grid; gap: 2px; }
.address-copy strong,
.address-copy span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.address-copy strong { font-size: 11px; }
.address-copy span { color: #758189; font-size: 9px; }

.card-actions { display: flex; gap: 1px; }
.card-actions button {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #718088;
  font-size: 15px;
}

.card-actions button:hover { background: #e6f3f8; color: #0782ba; }
.card-actions .delete:hover { background: #ffeded; color: #c64545; }

.empty-addresses {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 42px;
  padding: 7px 10px;
  border: 1px dashed #c8d2d7;
  border-radius: 8px;
  color: #6f7c84;
}

.empty-addresses > span { color: #078ccd; font-size: 22px; }
.empty-addresses p { margin: 0; font-size: 10px; line-height: 1.35; }

.schedule-card {
  margin-bottom: 10px;
  padding: 10px;
  border-radius: 13px;
}

.schedule-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 9px;
}

.eyebrow {
  display: block;
  margin-bottom: 2px;
  color: #0787c2;
  font-size: 9px;
  font-weight: 750;
  letter-spacing: .05em;
  text-transform: uppercase;
}

.schedule-head h2 { margin: 0; font-size: 15px; line-height: 1.2; }
.schedule-head p { margin: 2px 0 0; color: #748088; font-size: 10px; }

.schedule-actions { display: flex; align-items: center; gap: 9px; }
.schedule-actions > strong {
  padding: 4px 8px;
  border-radius: 7px;
  background: #edf3f6;
  color: #35434b;
  font-size: 10px;
}

.refresh-button {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: #eaf6fb;
  color: #0787c4;
}

.refresh-icon {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.hide-schedule-button {
  height: 30px;
  padding: 0 9px;
  border: 1px solid #d8e0e4;
  border-radius: 8px;
  background: #fff;
  color: #6f7c84;
  font-size: 9px;
  font-weight: 700;
}

.hide-schedule-button:hover { border-color: #efb0b0; color: #b54646; }

.refresh-button:hover { background: #daf0f8; }
.refresh-button:disabled { cursor: wait; }
.refresh-button.spinning .refresh-icon { animation: refreshSpin 1s linear infinite; }

.schedule-loading { display: grid; gap: 6px; padding: 8px 0; }
.schedule-loading i {
  height: 18px;
  border-radius: 6px;
  background: linear-gradient(90deg, #edf1f3, #fafbfb, #edf1f3);
  background-size: 200% 100%;
  animation: scheduleShimmer 1.2s infinite;
}
.schedule-loading i:nth-child(2) { width: 84%; }
.schedule-loading i:nth-child(3) { width: 68%; }

.status-alert {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 9px;
  padding: 7px 9px;
  border-left: 3px solid #f6c928;
  border-radius: 6px;
  background: #fff8df;
}

.status-alert strong { font-size: 10px; }
.status-alert span { color: #7c7045; font-size: 9px; }

.schedule-group + .schedule-group {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid #e2e7e9;
}

.group-name {
  margin-bottom: 6px;
  color: #3a4850;
  font-size: 10px;
  font-weight: 750;
}

/* Hour tables. Every hour is a column of two boxes — the time label on top of
   the status bar — standing on a common baseline. The closer a column is to
   "now" (--lift from cellLift), the taller it grows: the bar by up to
   --bar-grow, the label slightly. Today and tomorrow share the style; tomorrow
   is just lower, so the popup stays within 600px. */
.hour-table {
  --label-base: 38px;
  --label-grow: 4px;
  --bar-base: 34px;
  --bar-grow: 16px;
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  padding: 4px 4px 4px 0;
  border: 1px solid #d5dce0;
  border-radius: 9px;
  background: #fff;
}
.hour-table-tomorrow {
  --label-base: 32px;
  --bar-base: 28px;
  margin-top: 6px;
}
.hour-table-title {
  display: flex;
  align-items: flex-end;
  padding: 0 10px 10px;
  color: #14213d;
  font-size: 12px;
  line-height: 1.2;
}
.hour-cols {
  display: grid;
  grid-template-columns: repeat(24, minmax(0, 1fr));
  align-items: end;
  column-gap: 2px;
}
.hour-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.hour-label,
.schedule-cell {
  border: 1px solid color-mix(in srgb, #078ccd calc(var(--lift, 0) * 60%), #c9cfd3);
  border-radius: 4px;
  transition: height .8s ease, border-color .8s ease, background-color .8s ease;
}
.hour-label {
  display: flex;
  align-items: center;
  justify-content: center;
  height: calc(var(--label-base) + var(--lift, 0) * var(--label-grow));
  background: #f6f8f9;
  color: #14213d;
  font-size: calc(10px + var(--lift, 0) * 2px);
  font-weight: 700;
  line-height: 1;
  writing-mode: vertical-rl;
}
.hour-label small { font: inherit; }
.is-now .hour-label { background: #e3f2fa; color: #078ccd; }
.schedule-cell {
  position: relative;
  display: block;
  height: calc(var(--bar-base) + var(--lift, 0) * var(--bar-grow));
  min-width: 0;
  overflow: hidden;
  background-position: center;
  background-repeat: no-repeat;
  background-size: 16px 16px;
}

.now-marker {
  position: absolute;
  top: 0;
  bottom: 0;
  z-index: 1;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: #078ccd;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, .7);
  transition: left .8s ease;
  pointer-events: none;
}

/* "Now" panel above the table: state, next change and time left. */
.now-panel {
  --now-accent: #7a8790;
  --now-soft: #f5f7f8;
  --now-line: #e2e7e9;
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
  padding: 7px 12px;
  border: 1px solid var(--now-line);
  border-radius: 9px;
  background: var(--now-soft);
}
.now-on { --now-accent: #23834a; --now-soft: #eef9f1; --now-line: #cdebd6; }
.now-off { --now-accent: #33414a; --now-soft: #eef0f2; --now-line: #d3d8dc; }
.now-maybe { --now-accent: #a07400; --now-soft: #fff8df; --now-line: #f1e0a3; }
.now-clock {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-right: 12px;
  border-right: 1px solid var(--now-line);
  line-height: 1;
}
.now-clock strong {
  color: #14213d;
  font-size: 21px;
  font-weight: 750;
  letter-spacing: -.01em;
  font-variant-numeric: tabular-nums;
}
.now-body { flex: 1; min-width: 0; }
.now-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.now-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--now-accent);
  font-size: 14px;
  font-weight: 750;
  white-space: nowrap;
}
.now-state i { width: 9px; height: 9px; border-radius: 50%; background: var(--now-accent); }
.now-change { color: #2b3940; font-size: 13px; line-height: 1.3; text-align: right; }
.now-change b { color: #14213d; font-weight: 750; font-variant-numeric: tabular-nums; }
.now-progress {
  height: 4px;
  margin-top: 6px;
  overflow: hidden;
  border-radius: 2px;
  background: color-mix(in srgb, var(--now-accent) 16%, transparent);
}
.now-progress i { display: block; height: 100%; border-radius: 2px; background: var(--now-accent); transition: width .4s ease; }
.slot-yes { background-color: #fff; background-image: none; }
.slot-no { background-color: #d3d4d5; background-image: url('/icons/elec-off.svg'); }
.slot-maybe { background-color: #e1e3e4; background-image: url('/icons/elec-maybe.svg'); }
/* Half-hour cells: one half without power gets a whole 11×11 icon centred in
   that half (percentage positions are corrected for the icon width). */
.slot-first {
  background:
    url('/icons/elec-off.svg') no-repeat calc(25% - 2.75px) center / 11px 11px,
    linear-gradient(to right, #d3d4d5 50%, #fff 50%);
}
.slot-second {
  background:
    url('/icons/elec-off.svg') no-repeat calc(75% + 2.75px) center / 11px 11px,
    linear-gradient(to right, #fff 50%, #d3d4d5 50%);
}
.slot-mfirst {
  background:
    url('/icons/elec-maybe.svg') no-repeat calc(25% - 2.75px) center / 11px 11px,
    linear-gradient(to right, #e1e3e4 50%, #fff 50%);
}
.slot-msecond {
  background:
    url('/icons/elec-maybe.svg') no-repeat calc(75% + 2.75px) center / 11px 11px,
    linear-gradient(to right, #fff 50%, #e1e3e4 50%);
}
.slot-unknown { background: repeating-linear-gradient(135deg, #e8ecee, #e8ecee 3px, #f5f7f8 3px, #f5f7f8 6px); }

.schedule-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 9px;
}

.schedule-legend { display: flex; gap: 12px; color: #707d85; font-size: 9px; }
.schedule-legend span { display: inline-flex; align-items: center; gap: 4px; }
.schedule-legend i {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  border-radius: 3px;
  background-position: center;
  background-repeat: no-repeat;
  background-size: contain;
}

.legend-power { border: 1px solid #cdd5d9; background-color: #fff; }
.legend-maybe { background-color: #e1e3e4; background-image: url('/icons/elec-maybe.svg'); }
.legend-off { background-color: #d3d4d5; background-image: url('/icons/elec-off.svg'); }
.schedule-meta small { color: #939da2; font-size: 9px; }
.schedule-freshness { display: flex; align-items: center; gap: 8px; }
.freshness-badge {
  padding: 3px 7px;
  border-radius: 6px;
  font-size: 9px;
  font-weight: 750;
  white-space: nowrap;
}
.freshness-fresh { background: #e3f6ea; color: #23834a; }
.freshness-stale { background: #fdeaea; color: #b54646; }
.freshness-checking { background: #edf3f6; color: #5d6b73; }
.check-now {
  height: 22px;
  padding: 0 8px;
  border: 1px solid #cfe3ec;
  border-radius: 6px;
  background: #fff;
  color: #0787c4;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.check-now:hover { background: #eaf6fb; }
.check-now:disabled { cursor: wait; opacity: .7; }

.no-group,
.schedule-error { margin: 8px 0 0; font-size: 10px; line-height: 1.4; }
.no-group { color: #6f7b82; }
.schedule-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 8px;
  border-radius: 6px;
  background: #fff0f0;
  color: #b54646;
}

.schedule-error > span { flex: 1; }
.schedule-error button,
.settings-button {
  flex: 0 0 auto;
  padding: 6px 9px;
  border: 0;
  border-radius: 7px;
  background: #078ccd;
  color: #fff;
  font-size: 9px;
  font-weight: 750;
}

.schedule-disabled { min-height: 180px; }
.disabled-actions { display: flex; gap: 7px; margin-top: 8px; }
.dtek-button {
  padding: 6px 11px;
  border: 1px solid #078ccd;
  border-radius: 7px;
  background: #fff;
  color: #078ccd;
  font-size: 9px;
  font-weight: 750;
}

.schedule-placeholder {
  display: grid;
  place-items: center;
  min-height: 220px;
  margin-bottom: 10px;
  padding: 25px;
  border-radius: 13px;
  text-align: center;
}

.schedule-placeholder > span { color: #0891cf; font-size: 38px; }
.schedule-placeholder h2 { margin: 5px 0 0; font-size: 14px; }
.schedule-placeholder p { margin: 5px 0 0; color: #76828a; font-size: 10px; }

.bottom-actions { display: grid; grid-template-columns: 1fr 210px; gap: 8px; }
.primary,
.secondary { height: 38px; border-radius: 9px; font-weight: 700; }

.primary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 13px;
  border: 0;
  background: #078ccd;
  color: white;
}

.primary:hover { background: #067fb9; }
.primary:disabled { cursor: not-allowed; opacity: .55; }
.primary b { font-size: 18px; }

.secondary {
  border: 1px solid #c9d3d8;
  background: #fff;
  color: #334149;
  font-size: 11px;
}

.secondary:hover { border-color: #078ccd; color: #0783bb; }

.message {
  margin: 8px 0 0;
  padding: 7px 9px;
  border-radius: 7px;
  background: #e8f5fb;
  color: #0879ae;
  text-align: center;
  font-size: 10px;
}

footer {
  margin-top: 8px;
  color: #8c969b;
  text-align: center;
  font-size: 9px;
}

.access-alert {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  padding: 7px 9px;
  border-left: 3px solid #f6c928;
  border-radius: 8px;
  background: #fff8df;
  color: #6d5f2d;
  font-size: 10px;
}

.access-alert span { flex: 1; }
.access-alert button {
  flex: 0 0 auto;
  padding: 6px 10px;
  border: 0;
  border-radius: 7px;
  background: #078ccd;
  color: #fff;
  font-size: 10px;
  font-weight: 750;
}

/* Phone layout: the popup opens as a full-screen page (Firefox for Android),
   so drop the fixed 800×600 panel, let the page scroll, stack the blocks,
   enlarge text and touch targets, and split the 24-hour table into two rows
   of 12 hours. */
html.is-mobile,
html.is-mobile body,
html.is-mobile .app-shell {
  width: 100%;
  min-width: 0;
  max-width: none;
  height: auto;
  min-height: 100%;
  max-height: none;
  overflow: visible;
}

html.is-mobile #app { height: auto; overflow: visible; }
html.is-mobile body { font-size: 14px; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
html.is-mobile .app-shell { padding: 12px 10px calc(16px + env(safe-area-inset-bottom)); }

html.is-mobile .app-header { flex-wrap: wrap; row-gap: 10px; margin-bottom: 10px; }
html.is-mobile .brand-copy { flex: 1; }
html.is-mobile .brand-copy h1 { font-size: 20px; }
html.is-mobile .brand-copy p { font-size: 13px; }
html.is-mobile .autofill-switch { width: 100%; justify-content: space-between; margin-left: 0; padding: 10px 12px; border: 1px solid #d8e0e4; border-radius: 12px; background: #fff; }
html.is-mobile .autofill-switch > span { text-align: left; }
html.is-mobile .autofill-switch strong { font-size: 14px; }
html.is-mobile .autofill-switch small { font-size: 12px; }

html.is-mobile .access-alert { flex-wrap: wrap; font-size: 13px; }
html.is-mobile .access-alert button { min-height: 40px; padding: 0 16px; font-size: 14px; }

html.is-mobile .address-panel { padding: 12px; }
html.is-mobile .section-heading h2 { font-size: 15px; }
html.is-mobile .section-heading > div > span { font-size: 12px; }
html.is-mobile .add-address { min-height: 40px; padding: 0 12px; font-size: 14px; }
html.is-mobile .address-strip { flex-direction: column; overflow: visible; }
html.is-mobile .address-card { width: 100%; min-width: 0; min-height: 56px; padding: 8px 10px; }
html.is-mobile .address-copy strong { font-size: 15px; }
html.is-mobile .address-copy span { font-size: 12px; }
html.is-mobile .card-actions { gap: 4px; }
html.is-mobile .card-actions button { width: 40px; height: 40px; font-size: 20px; background: #f1f5f7; }
html.is-mobile .empty-addresses p { font-size: 13px; }

html.is-mobile .schedule-card { padding: 12px; }
html.is-mobile .schedule-head { flex-wrap: wrap; align-items: flex-start; }
html.is-mobile .schedule-head > div:first-child { flex: 1 1 100%; }
html.is-mobile .eyebrow { font-size: 11px; }
html.is-mobile .schedule-head h2 { font-size: 18px; }
html.is-mobile .schedule-head p { font-size: 13px; }
html.is-mobile .schedule-actions { flex: 1 1 100%; }
html.is-mobile .schedule-actions > strong { margin-right: auto; font-size: 13px; }
html.is-mobile .hide-schedule-button { height: 40px; padding: 0 14px; font-size: 13px; }
html.is-mobile .refresh-button { width: 40px; height: 40px; }
html.is-mobile .refresh-icon { width: 20px; height: 20px; }
html.is-mobile .status-alert { flex-wrap: wrap; }
html.is-mobile .status-alert strong { font-size: 13px; }
html.is-mobile .status-alert span { font-size: 12px; }
html.is-mobile .group-name { font-size: 13px; }

html.is-mobile .hour-table {
  --label-base: 24px;
  --label-grow: 2px;
  --bar-base: 32px;
  --bar-grow: 14px;
  grid-template-columns: minmax(0, 1fr);
  padding: 0 4px 4px;
}
html.is-mobile .hour-table-tomorrow { --label-base: 22px; --bar-base: 28px; }
html.is-mobile .hour-table-title { padding: 7px 6px; font-size: 14px; }
html.is-mobile .hour-cols { grid-template-columns: repeat(12, minmax(0, 1fr)); row-gap: 6px; }
html.is-mobile .hour-label { font-size: calc(12px + var(--lift, 0) * 2px); writing-mode: horizontal-tb; }
html.is-mobile .hour-label small { display: none; }
html.is-mobile .now-panel { padding: 8px 10px; }
html.is-mobile .now-clock strong { font-size: 24px; }
html.is-mobile .now-line { flex-direction: column; align-items: flex-start; gap: 3px; }
html.is-mobile .now-state { font-size: 16px; }
html.is-mobile .now-change { font-size: 14px; text-align: left; }
html.is-mobile .schedule-cell { background-size: 15px 15px; }

html.is-mobile .schedule-meta { flex-direction: column; align-items: stretch; gap: 10px; }
html.is-mobile .schedule-legend { flex-wrap: wrap; gap: 8px 14px; font-size: 12px; }
html.is-mobile .schedule-freshness { flex-wrap: wrap; }
html.is-mobile .schedule-meta small { font-size: 12px; }
html.is-mobile .freshness-badge { font-size: 12px; }
html.is-mobile .check-now { width: 100%; height: 40px; font-size: 14px; }
html.is-mobile .no-group,
html.is-mobile .schedule-error { font-size: 13px; }
html.is-mobile .schedule-error { flex-direction: column; align-items: stretch; }
html.is-mobile .schedule-error button,
html.is-mobile .settings-button,
html.is-mobile .dtek-button { min-height: 40px; padding: 0 14px; font-size: 14px; }
html.is-mobile .disabled-actions { flex-wrap: wrap; justify-content: center; }

html.is-mobile .schedule-placeholder { min-height: 0; padding: 22px 14px; }
html.is-mobile .schedule-placeholder h2 { font-size: 17px; }
html.is-mobile .schedule-placeholder p { font-size: 13px; }

html.is-mobile .bottom-actions { grid-template-columns: 1fr; }
html.is-mobile .primary,
html.is-mobile .secondary { height: 48px; font-size: 15px; }
html.is-mobile .message { font-size: 13px; }
html.is-mobile footer { font-size: 12px; }

@keyframes refreshSpin { to { transform: rotate(360deg); } }
@keyframes scheduleShimmer { to { background-position: -200% 0; } }

</style>
