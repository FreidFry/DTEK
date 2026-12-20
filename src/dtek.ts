// DTEK requests made by the popup itself, without an open DTEK tab.
//
// The first check of a browser session downloads the outage page once to get
// the CSRF token. Later checks are a single small POST, like the site's own:
// `updateFact` tells DTEK which schedule version we have, and the answer
// contains `fact` and `preset` only when there is a newer one.
import type { Region } from './regions'

export type HourStatuses = Record<string, string>

export type RawPreset = {
  days?: Record<string, string>
  sch_names?: Record<string, string>
  data?: Record<string, Record<string, HourStatuses>>
  updateFact?: string
}

export type RawFact = {
  data?: Record<string, Record<string, HourStatuses>>
  today?: number | string
  update?: string
}

export type AddressScheduleRecord = {
  sub_type?: string
  start_date?: string
  end_date?: string
  sub_type_reason?: string[]
}

export type AddressAjaxResponse = {
  result?: boolean
  data?: Record<string, AddressScheduleRecord>
  updateTimestamp?: string
  fact?: RawFact
  preset?: RawPreset
}

export type DtekAnswer = {
  answer: AddressAjaxResponse
  // null: the schedule version passed as knownVersion is still current.
  schedule: { preset: RawPreset; fact: RawFact } | null
}

type Csrf = { param: string; token: string }
type PageData = { csrf: Csrf; preset: RawPreset; fact: RawFact }
type AddressFields = { city: string; street: string; house: string }

// The site's protection answered instead of DTEK. Only a real page load can
// pass its browser check, so repeating the request does not help.
export class ProtectionError extends Error {
  constructor() {
    super('защита сайта DTEK запросила проверку браузера')
  }
}

class CsrfError extends Error {}

// Any version older than the published one makes DTEK send the full schedule.
const OLD_VERSION = '01.01.2020 00:00'
const FIELD_NAMES = { city: 'city', street: 'street', house: 'house_num' }

// Session storage lives as long as DTEK's own session cookies: until the
// browser is closed.
async function readSession<T>(key: string): Promise<T | undefined> {
  return (await chrome.storage.session.get(key))[key] as T | undefined
}

const csrfKey = (region: Region) => `csrf:${region.key}`
const blockKey = (region: Region) => `blockedAt:${region.key}`
const manualKey = (addressId: string) => `manualAt:${addressId}`

export async function readBlockedAt(region: Region) {
  return (await readSession<number>(blockKey(region))) ?? 0
}

export async function readManualCheckAt(addressId: string) {
  return (await readSession<number>(manualKey(addressId))) ?? 0
}

export async function writeManualCheckAt(addressId: string) {
  await chrome.storage.session.set({ [manualKey(addressId)]: Date.now() })
}

function isProtectionPage(text: string) {
  return /_Incapsula_Resource|Incapsula incident/i.test(text)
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

async function fetchPage(region: Region): Promise<PageData> {
  const response = await fetch(`${region.origin}/ua/shutdowns`, {
    credentials: 'include',
    cache: 'no-store',
  })
  const html = await response.text()
  const page = new DOMParser().parseFromString(html, 'text/html')
  const param = page.querySelector('meta[name="csrf-param"]')?.getAttribute('content')
  const token = page.querySelector('meta[name="csrf-token"]')?.getAttribute('content')
  if (!param || !token) {
    // The real page also loads an Incapsula script, so the marker means a
    // block only when the page itself is missing.
    if (response.status === 403 || isProtectionPage(html)) throw new ProtectionError()
    throw new Error('DTEK временно не отвечает')
  }
  if (!response.ok) throw new Error('DTEK временно не отвечает')
  const csrf = { param, token }
  await chrome.storage.session.set({ [csrfKey(region)]: csrf })
  return {
    csrf,
    preset: parsePageData<RawPreset>(html, 'preset'),
    fact: parsePageData<RawFact>(html, 'fact'),
  }
}

async function postAddress(region: Region, address: AddressFields, csrf: Csrf, version: string) {
  const body = new URLSearchParams()
  body.set('method', 'getHomeNum')
  region.fields.forEach((kind, index) => {
    body.set(`data[${index}][name]`, FIELD_NAMES[kind])
    body.set(`data[${index}][value]`, address[kind])
  })
  body.set(`data[${region.fields.length}][name]`, 'updateFact')
  body.set(`data[${region.fields.length}][value]`, version)
  body.set(csrf.param, csrf.token)

  const response = await fetch(`${region.origin}/ua/ajax`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    body,
  })
  const text = await response.text()
  if (response.status === 400) throw new CsrfError()
  if (response.status === 403 || isProtectionPage(text)) throw new ProtectionError()
  if (!response.ok) throw new Error('DTEK не ответил на запрос адреса')
  try {
    return JSON.parse(text) as AddressAjaxResponse
  } catch {
    throw new Error('DTEK вернул неожиданный ответ')
  }
}

async function request(region: Region, address: AddressFields, knownVersion: string): Promise<DtekAnswer> {
  const csrf = await readSession<Csrf>(csrfKey(region))
  if (csrf) {
    try {
      const answer = await postAddress(region, address, csrf, knownVersion || OLD_VERSION)
      if (answer.fact && answer.preset) {
        return { answer, schedule: { fact: answer.fact, preset: answer.preset } }
      }
      if (knownVersion) return { answer, schedule: null }
      // No schedule in the answer and none of our own: read it from the page.
    } catch (error) {
      if (!(error instanceof CsrfError)) throw error
      // The DTEK session has expired: the page gives a new token.
    }
  }

  const page = await fetchPage(region)
  let answer: AddressAjaxResponse
  try {
    answer = await postAddress(region, address, page.csrf, page.fact.update || OLD_VERSION)
  } catch (error) {
    if (error instanceof CsrfError) throw new Error('DTEK не принял запрос адреса', { cause: error })
    throw error
  }
  return { answer, schedule: { fact: answer.fact ?? page.fact, preset: answer.preset ?? page.preset } }
}

export async function requestAddress(region: Region, address: AddressFields, knownVersion: string) {
  try {
    const result = await request(region, address, knownVersion)
    await chrome.storage.session.remove(blockKey(region))
    return result
  } catch (error) {
    if (error instanceof ProtectionError) {
      await chrome.storage.session.set({ [blockKey(region)]: Date.now() })
    }
    throw error
  }
}
