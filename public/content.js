(() => {
  'use strict'

  const DEFAULTS = {
    addresses: [],
    activeAddressId: null,
    autoFill: true,
    scheduleEnabled: false,
    scheduleRefreshRequestedAt: null,
    pendingCapture: null,
  }
  // Regional DTEK sites share one engine. Keep in sync with src/regions.ts.
  const REGIONS = {
    dnem: { fields: ['city', 'street', 'house'] },
    kem: { fields: ['street', 'house'], city: 'м. Київ' },
    krem: { fields: ['city', 'street', 'house'] },
    oem: { fields: ['city', 'street', 'house'] },
    dem: { fields: ['city', 'street', 'house'] },
  }
  const DEFAULT_REGION = 'dnem'
  const REGION = (() => {
    const match = /(?:^|\.)dtek-([a-z]+)\.com\.ua$/.exec(location.hostname)
    return match && REGIONS[match[1]] ? match[1] : DEFAULT_REGION
  })()
  // Form fields of this site, in the order they are filled.
  const FIELD_ORDER = REGIONS[REGION].fields
  // Every saved address has all three parts (Kyiv stores a fixed city).
  const ADDRESS_PARTS = ['city', 'street', 'house']
  const FIELD_NAMES = { city: 'city', street: 'street', house: 'house_num' }
  const CAPTURE_TTL = 5 * 60 * 1000
  const PAGE_SOURCE = 'dtek-address-extension'
  const LABELS = { city: 'город', street: 'улицу', house: 'дом' }
  const FIELD_PATTERNS = {
    city: /населен|населён|місто|город|city|locality|settlement/i,
    street: /вулиц|улиц|street|район|district/i,
    house: /будин|дом|house|building/i,
  }
  const OPTION_SELECTOR = [
    '[role="option"]',
    '[class*="option"]',
    '[class*="suggestion"]',
    '.autocomplete-items > div',
    '[class*="autocomplete"] li',
    '[class*="dropdown"] li',
    '.select2-results__option',
    '.ui-menu-item',
  ].join(',')

  let filling = false
  let captured = {}
  let captureStep = 0
  let lastActiveInput = null
  let toastTimer = null

  function storageGet(defaults) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(defaults, (result) => {
        const error = chrome.runtime.lastError
        if (error) reject(error)
        else resolve(result)
      })
    })
  }

  function storageSet(values) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set(values, () => {
        const error = chrome.runtime.lastError
        if (error) reject(error)
        else resolve()
      })
    })
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const normalize = (value) =>
    String(value ?? '')
      .replace(/[’`]/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .toLocaleLowerCase('uk-UA')

  function validAddressPart(value) {
    const normalized = normalize(value)
    return Boolean(normalized && normalized !== 'undefined' && normalized !== 'null')
  }

  function validSavedAddress(address) {
    return ADDRESS_PARTS.every((kind) => validAddressPart(address?.[kind]))
  }

  // Addresses saved before multi-region support belong to DTEK Dnipro.
  const addressRegion = (address) => (REGIONS[address?.region] ? address.region : DEFAULT_REGION)
  const isLocalAddress = (address) => addressRegion(address) === REGION

  function parseScheduleData(text, property) {
    const marker = new RegExp(`DisconSchedule\\.${property}\\s*=\\s*`)
    const match = marker.exec(text)
    if (!match) return null
    const valueStart = match.index + match[0].length
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = valueStart; index < text.length; index += 1) {
      const character = text[index]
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
        if (depth === 0) return JSON.parse(text.slice(valueStart, index + 1))
      }
    }
    return null
  }

  // Read DisconSchedule only from inline scripts instead of serializing the
  // whole page with innerHTML.
  function readPageSchedule() {
    let preset = null
    let fact = null
    for (const script of document.querySelectorAll('script:not([src])')) {
      const text = script.textContent || ''
      if (!text.includes('DisconSchedule.')) continue
      try {
        preset ??= parseScheduleData(text, 'preset')
        fact ??= parseScheduleData(text, 'fact')
      } catch {
        // Malformed block: try the next script.
      }
      if (preset && fact) break
    }
    return preset || fact ? { preset, fact } : null
  }

  function findHouseRecord(data, house) {
    if (!data || typeof data !== 'object') return undefined
    const wanted = normalize(house)
    return data[house] || Object.entries(data).find(([candidate]) => normalize(candidate) === wanted)?.[1]
  }

  // Cache format 2 stores raw data for the address' groups only. "Today" and
  // "tomorrow" are computed by the popup at display time.
  function buildCacheEntry(address, record, answer, schedule, source) {
    const preset = schedule?.preset || {}
    const fact = schedule?.fact || {}
    const groups = Array.isArray(record.sub_type_reason) ? record.sub_type_reason : []
    const factData = {}
    for (const [day, dayGroups] of Object.entries(fact.data || {})) {
      const picked = {}
      for (const group of groups) if (dayGroups?.[group]) picked[group] = dayGroups[group]
      factData[day] = picked
    }
    const checkedAt = Date.now()
    return {
      format: 2,
      addressId: address.id,
      source,
      groups,
      groupNames: Object.fromEntries(groups.map((group) => [group, preset.sch_names?.[group] || group])),
      preset: Object.fromEntries(groups.map((group) => [group, preset.data?.[group] || {}])),
      fact: { today: fact.today ?? null, data: factData },
      status: record.sub_type || '',
      statusFrom: record.start_date || '',
      statusTo: record.end_date || '',
      updatedAt: fact.update || preset.updateFact || answer?.updateTimestamp || '',
      checkedAt,
      factUpdate: fact.update || '',
    }
  }

  async function writeCacheEntries(entries) {
    if (!entries.length) return
    const stored = await storageGet({ scheduleCache: {} })
    const scheduleCache = { ...stored.scheduleCache }
    for (const entry of entries) scheduleCache[entry.addressId] = entry
    await storageSet({ scheduleCache })
  }

  // Address ids already refreshed during this page load.
  const refreshedThisLoad = new Set()

  async function handleSiteAnswer(fields, answer, schedule, source) {
    if (!answer?.result || !answer.data) return []
    const settings = await storageGet(DEFAULTS)
    const city = FIELD_ORDER.includes('city') ? normalize(fields.city) : null
    const street = normalize(fields.street)
    // DTEK adds fact and preset to the answer when the page's copy is outdated.
    const pageSchedule =
      answer.fact && answer.preset
        ? { fact: answer.fact, preset: answer.preset }
        : schedule?.preset || schedule?.fact
          ? schedule
          : readPageSchedule()
    const entries = []
    for (const address of settings.addresses) {
      if (!validSavedAddress(address) || !isLocalAddress(address) || refreshedThisLoad.has(address.id)) continue
      if (city !== null && normalize(address.city) !== city) continue
      if (normalize(address.street) !== street) continue
      const record = findHouseRecord(answer.data, address.house)
      if (!record) continue
      entries.push(buildCacheEntry(address, record, answer, pageSchedule, source))
      refreshedThisLoad.add(address.id)
    }
    await writeCacheEntries(entries)
    return entries
  }

  function listenForSiteAnswers() {
    window.addEventListener('message', (event) => {
      if (event.source !== window || event.origin !== location.origin) return
      const data = event.data
      if (!data || data.source !== PAGE_SOURCE || data.type !== 'getHomeNum') return
      if (!data.fields || typeof data.fields !== 'object') return
      handleSiteAnswer(data.fields, data.response, data.schedule, 'page').catch(() => {})
    })
    window.postMessage({ source: PAGE_SOURCE, type: 'ready' }, location.origin)
  }

  // Used only when the popup asked for a refresh of the active address.
  async function requestActiveAddress(address) {
    const csrfParam = document.querySelector('meta[name="csrf-param"]')?.getAttribute('content')
    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content')
    if (!csrfParam || !csrfToken) throw new Error('DTEK не вернул защитный токен')

    const body = new URLSearchParams()
    body.set('method', 'getHomeNum')
    FIELD_ORDER.forEach((kind, index) => {
      body.set(`data[${index}][name]`, FIELD_NAMES[kind])
      body.set(`data[${index}][value]`, address[kind])
    })
    body.set(csrfParam, csrfToken)

    const response = await fetch('/ua/ajax', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body,
    })
    if (!response.ok) throw new Error('DTEK не ответил на запрос адреса')
    const answer = await response.json()
    const entries = await handleSiteAnswer(
      { city: address.city, street: address.street },
      answer,
      readPageSchedule(),
      'page-request',
    )
    if (!entries.some((entry) => entry.addressId === address.id)) {
      throw new Error('Дом не найден в актуальных данных DTEK')
    }
  }

  async function refreshIfRequested(settings, activeAddress) {
    const requestedAt = Number(settings.scheduleRefreshRequestedAt || 0)
    if (!requestedAt || Date.now() - requestedAt >= CAPTURE_TTL) return
    if (!validSavedAddress(activeAddress)) {
      await storageSet({ scheduleRefreshRequestedAt: null })
      return
    }
    // The refresh is meant for the site of another region.
    if (!isLocalAddress(activeAddress)) return
    showToast('Обновляю сохранённый график…', 'progress', 0)
    try {
      // Requested explicitly from the popup: ask DTEK right away. A later
      // answer of the site for the same address is then skipped for this load.
      if (!refreshedThisLoad.has(activeAddress.id)) await requestActiveAddress(activeAddress)
      showToast('График обновлён и сохранён', 'success', 5000)
    } catch {
      showToast('Не удалось прочитать актуальный график DTEK', 'error', 7000)
    } finally {
      await storageSet({ scheduleRefreshRequestedAt: null }).catch(() => {})
    }
  }

  function isVisible(element) {
    if (!(element instanceof HTMLElement)) return false
    const style = getComputedStyle(element)
    const rect = element.getBoundingClientRect()
    return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 3 && rect.height > 3
  }

  function fieldContext(input) {
    const label = input.id ? document.querySelector(`label[for="${CSS.escape(input.id)}"]`) : null
    const parent = input.closest('label, [class*="field"], [class*="input"], [class*="select"], .form-group')
    return [
      input.name,
      input.id,
      input.placeholder,
      input.getAttribute('aria-label'),
      label?.textContent,
      parent?.textContent?.slice(0, 160),
    ]
      .filter(Boolean)
      .join(' ')
  }

  function candidateInputs() {
    const inputs = [...document.querySelectorAll('input:not([type]), input[type="text"], input[role="combobox"]')]
      .filter((input) => !input.readOnly && isVisible(input))

    const formLike = inputs.filter((input) => {
      const context = fieldContext(input)
      return (
        input.getAttribute('role') === 'combobox' ||
        input.getAttribute('aria-autocomplete') ||
        Object.values(FIELD_PATTERNS).some((pattern) => pattern.test(context))
      )
    })
    return formLike.length >= FIELD_ORDER.length ? formLike : inputs
  }

  function findFields() {
    const inputs = candidateInputs()
    const fields = Object.fromEntries(
      FIELD_ORDER.map((kind) => [kind, document.querySelector(`#discon_form #${FIELD_NAMES[kind]}`)]),
    )
    for (const kind of FIELD_ORDER) {
      if (fields[kind] instanceof HTMLInputElement && isVisible(fields[kind])) continue
      fields[kind] = inputs.find(
        (input) => !Object.values(fields).includes(input) && FIELD_PATTERNS[kind].test(fieldContext(input)),
      )
    }

    const missing = FIELD_ORDER.filter((kind) => !fields[kind])
    if (missing.length) {
      const unused = inputs
        .filter((input) => !Object.values(fields).includes(input))
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      for (const kind of missing) fields[kind] = unused.shift()
    }
    return FIELD_ORDER.every((kind) => fields[kind]) ? fields : null
  }

  async function waitForFields(timeout = 20000) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeout) {
      const fields = findFields()
      if (fields) return fields
      await sleep(50)
    }
    throw new Error('Поля адреса не найдены')
  }

  async function waitForActiveField(kind, timeout = 12000) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeout) {
      const field = findFields()?.[kind]
      if (field instanceof HTMLInputElement && field.isConnected && isVisible(field) && !field.disabled) {
        return field
      }
      await sleep(40)
    }
    throw new Error(`Поле «${LABELS[kind]}» недоступно`)
  }

  function setNativeValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  async function typeValue(input, value) {
    const startedAt = Date.now()
    while (input.disabled && Date.now() - startedAt < 12000) await sleep(30)
    if (input.disabled) throw new Error(`Поле «${LABELS[kindForInput(input, findFields())] || input.name}» недоступно`)
    input.scrollIntoView({ block: 'center', behavior: 'auto' })
    input.focus()
    input.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    setNativeValue(input, '')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }))
    // The DTEK autocomplete filters from the current complete input value.
    // Supplying the saved value in one input event is both faster and less
    // error-prone than reproducing every individual keyboard stroke.
    setNativeValue(input, value)
    input.dispatchEvent(new KeyboardEvent('keyup', { key: value.at(-1) || '', bubbles: true }))
  }

  function visibleOptions(input) {
    const listId = input.getAttribute('aria-controls') || input.getAttribute('aria-owns')
    const controlled = listId ? document.getElementById(listId) : null
    const roots = controlled ? [controlled, document] : [document]
    const options = roots.flatMap((root) => [...root.querySelectorAll(OPTION_SELECTOR)])
    return [...new Set(options)].filter(
      (option) => isVisible(option) && normalize(option.textContent).length > 0 && !option.contains(input),
    )
  }

  function optionValues(option) {
    const values = [
      option.querySelector('input[type="hidden"]')?.value,
      option.getAttribute('data-value'),
      option.getAttribute('data-val'),
      option.getAttribute('value'),
      option.getAttribute('aria-label'),
      option.getAttribute('title'),
      option.textContent,
    ]
      .map(normalize)
      .filter(Boolean)
    return [...new Set(values)]
  }

  function selectedOptionValue(option) {
    if (!(option instanceof Element)) return ''
    const values = [
      option.querySelector('input[type="hidden"]')?.value,
      option.getAttribute('data-value'),
      option.getAttribute('data-val'),
      option.getAttribute('aria-label'),
      option.textContent,
    ]
    return values.find(validAddressPart)?.trim() || ''
  }

  async function waitAndChoose(input, expected, kind, timeout = 10000) {
    const startedAt = Date.now()
    const wanted = normalize(expected)
    let lastCandidates = []
    while (Date.now() - startedAt < timeout) {
      const options = visibleOptions(input)
      // DTEK keeps the canonical address value in a hidden input inside each
      // suggestion. Prefer it over rendered text and never choose a partial
      // match: house "1" must not silently turn into house "10".
      let option = options.find((item) => optionValues(item).includes(wanted))
      if (!option && kind !== 'house') {
        // Some suggestions append a region to the visible label. Accept a
        // partial match only when it is unambiguous.
        const compatible = options.filter((item) =>
          optionValues(item).some((value) => value.includes(wanted) || wanted.includes(value)),
        )
        if (compatible.length === 1) option = compatible[0]
      }
      lastCandidates = options.flatMap(optionValues).slice(0, 4)
      if (option) {
        option.scrollIntoView({ block: 'nearest' })
        input.blur()
        option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        option.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        option.click()
        await sleep(40)
        return
      }
      await sleep(30)
    }
    const found = lastCandidates.length ? ` Найдено: ${lastCandidates.join(' | ')}` : ' Подсказки не появились.'
    throw new Error(`В списке нет значения «${expected}».${found}`)
  }

  async function fillAddress(address) {
    if (filling) return
    filling = true
    showToast('Ищу поля адреса…', 'progress')
    try {
      await waitForFields()
      for (let index = 0; index < FIELD_ORDER.length; index += 1) {
        const kind = FIELD_ORDER[index]
        showToast(`Выбираю ${LABELS[kind]} (${index + 1}/${FIELD_ORDER.length})…`, 'progress')
        const field = await waitForActiveField(kind)
        await typeValue(field, address[kind])
        await waitAndChoose(field, address[kind], kind)
      }
      showToast('Адрес успешно выбран', 'success')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Не удалось выбрать адрес', 'error', 7000)
    } finally {
      filling = false
    }
  }

  function showToast(text, state = 'progress', duration = 4000) {
    let toast = document.getElementById('dtek-address-extension-toast')
    if (!toast) {
      toast = document.createElement('div')
      toast.id = 'dtek-address-extension-toast'
      toast.innerHTML = '<span></span><div></div><button aria-label="Закрыть">×</button>'
      toast.querySelector('button').addEventListener('click', () => toast.remove())
      document.documentElement.appendChild(toast)
    }
    toast.dataset.state = state
    toast.querySelector('div').textContent = text
    if (toastTimer) clearTimeout(toastTimer)
    if (duration) toastTimer = setTimeout(() => toast?.remove(), duration)
  }

  function injectToastStyles() {
    if (document.getElementById('dtek-address-extension-styles')) return
    const style = document.createElement('style')
    style.id = 'dtek-address-extension-styles'
    style.textContent = `
      #dtek-address-extension-toast{position:fixed;z-index:2147483647;right:22px;bottom:22px;display:flex;align-items:center;gap:11px;max-width:390px;padding:13px 14px;border-radius:11px;background:#17232c;color:#fff;box-shadow:0 10px 35px #0005;font:600 14px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
      #dtek-address-extension-toast>span{width:10px;height:10px;flex:0 0 10px;border-radius:50%;background:#20a8e5;box-shadow:0 0 0 4px #20a8e533}
      #dtek-address-extension-toast[data-state="progress"]>span{animation:dtekPulse 1s infinite alternate}
      #dtek-address-extension-toast[data-state="success"]>span{background:#49c878;box-shadow:0 0 0 4px #49c87833}
      #dtek-address-extension-toast[data-state="error"]>span{background:#f05c5c;box-shadow:0 0 0 4px #f05c5c33}
      #dtek-address-extension-toast>div{flex:1}
      #dtek-address-extension-toast>button{border:0;background:transparent;color:#aeb8be;font:20px/1 sans-serif;cursor:pointer;padding:0 0 0 6px}
      @media (max-width:600px){#dtek-address-extension-toast{left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));max-width:none}#dtek-address-extension-toast>button{min-width:36px;min-height:36px;padding:0}}
      @keyframes dtekPulse{to{opacity:.35}}
    `
    document.documentElement.appendChild(style)
  }

  function closeAttentionBanner() {
    try {
      const container = document.querySelector(
        '.modal__container.m-attention__container.modal__container--firstPopup',
      )
      if (!container) return false

      const modal = container.closest('#modal-attention, .m-attention, .modal') || container
      const closeButton =
        container.querySelector('.m-attention__close, .modal__close, [data-micromodal-close]') ||
        modal.querySelector('[data-micromodal-close]')
      if (!(closeButton instanceof HTMLElement)) return false

      closeButton.click()
      return true
    } catch {
      return false
    }
  }

  function startAttentionBannerCloser() {
    if (closeAttentionBanner()) return

    // The banner is server-rendered and normally exists by document_idle.
    // Keep one inexpensive fallback for unusually slow page initialization
    // instead of observing every DOM mutation across the whole document.
    setTimeout(closeAttentionBanner, 500)
  }

  function optionFromEvent(target) {
    if (!(target instanceof Element)) return null
    return target.closest(OPTION_SELECTOR)
  }

  function kindForInput(input, fields) {
    return FIELD_ORDER.find((kind) => fields?.[kind] === input) || null
  }

  async function recordSelection(input, option = null) {
    if (filling || !(input instanceof HTMLInputElement)) return
    const fields = findFields()
    const kind = kindForInput(input, fields)
    if (!kind) return
    if (kind === FIELD_ORDER[0]) {
      captured = {}
      captureStep = 0
    }
    if (kind !== FIELD_ORDER[captureStep]) return
    await sleep(120)
    const inputValue = input.value.trim()
    const value = validAddressPart(inputValue) ? inputValue : selectedOptionValue(option)
    if (!validAddressPart(value)) return
    captured[kind] = value
    captureStep += 1

    if (captureStep < FIELD_ORDER.length) {
      const settings = await storageGet(DEFAULTS)
      if (settings.pendingCapture || settings.addresses.length === 0) {
        showToast(`Записано. Теперь выберите ${LABELS[FIELD_ORDER[captureStep]]}.`, 'progress', 0)
      }
      return
    }
    // Pointer and click events can arrive in a different order. Once the house
    // is committed, read the three live form fields together.
    const currentFields = findFields()
    const completeAddress = Object.fromEntries(
      FIELD_ORDER.map((fieldKind) => {
        const liveValue = currentFields?.[fieldKind]?.value?.trim()
        return [fieldKind, validAddressPart(liveValue) ? liveValue : captured[fieldKind]]
      }),
    )
    if (!FIELD_ORDER.includes('city')) completeAddress.city = REGIONS[REGION].city
    const missingKind = ADDRESS_PARTS.find((fieldKind) => !validAddressPart(completeAddress[fieldKind]))
    if (missingKind) {
      showToast(`Не удалось прочитать ${LABELS[missingKind]}. Выберите значение ещё раз.`, 'error', 7000)
      await storageSet({ pendingCapture: null })
      captured = {}
      captureStep = 0
      return
    }
    captured = completeAddress
    await saveCapturedAddress()
    captured = {}
    captureStep = 0
  }

  async function saveCapturedAddress() {
    const settings = await storageGet(DEFAULTS)
    const shouldAutoSaveFirst = settings.addresses.length === 0
    if (!settings.pendingCapture && !shouldAutoSaveFirst) return
    const missingKind = ADDRESS_PARTS.find((kind) => !validAddressPart(captured[kind]))
    if (missingKind) {
      showToast(`Адрес не сохранён: не выбран ${LABELS[missingKind]}.`, 'error', 7000)
      return
    }
    const now = Date.now()
    const targetId = settings.pendingCapture?.targetId || null
    const address = {
      id: targetId || `address-${now}-${Math.random().toString(36).slice(2, 7)}`,
      label: `${captured.street}, ${captured.house}`,
      region: REGION,
      city: captured.city,
      street: captured.street,
      house: captured.house,
      createdAt: now,
      updatedAt: now,
    }
    let addresses
    if (targetId) {
      addresses = settings.addresses.map((item) =>
        item.id === targetId ? { ...address, createdAt: item.createdAt || now } : item,
      )
    } else {
      addresses = [...settings.addresses, address]
    }
    await storageSet({ addresses, activeAddressId: address.id, pendingCapture: null })
    showToast(targetId ? 'Адрес перезаписан' : 'Адрес сохранён', 'success', 5000)
  }

  document.addEventListener(
    'focusin',
    (event) => {
      if (event.target instanceof HTMLInputElement) lastActiveInput = event.target
    },
    true,
  )

  document.addEventListener(
    'pointerdown',
    (event) => {
      const option = optionFromEvent(event.target)
      if (filling || !option) return
      const input = document.activeElement instanceof HTMLInputElement ? document.activeElement : lastActiveInput
      if (input) setTimeout(() => recordSelection(input, option), 250)
    },
    true,
  )

  document.addEventListener(
    'click',
    (event) => {
      const option = optionFromEvent(event.target)
      if (filling || !option) return
      if (lastActiveInput) setTimeout(() => recordSelection(lastActiveInput, option), 0)
    },
    true,
  )

  document.addEventListener(
    'keydown',
    (event) => {
      if (filling || event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return
      if (visibleOptions(event.target).length) setTimeout(() => recordSelection(event.target), 0)
    },
    true,
  )

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'DTEK_BEGIN_CAPTURE') {
      captured = {}
      captureStep = 0
      showToast(`Режим записи: выберите ${LABELS[FIELD_ORDER[0]]} на странице.`, 'progress', 0)
      sendResponse({ ok: true })
      return
    }
    if (message?.type === 'DTEK_FILL_ADDRESS') {
      storageGet(DEFAULTS).then((settings) => {
        const address = settings.addresses.find((item) => item.id === message.addressId)
        if (address && !isLocalAddress(address)) {
          showToast('Этот адрес сохранён на сайте DTEK другого региона', 'error', 7000)
        } else if (address) fillAddress(address)
      })
      sendResponse({ ok: true })
    }
  })

  async function initialize() {
    injectToastStyles()
    const settings = await storageGet(DEFAULTS)
    const activeAddress = settings.addresses.find((item) => item.id === settings.activeAddressId)
    refreshIfRequested(settings, activeAddress).catch(() => {})
    if (settings.pendingCapture) {
      const startedAt = Number(settings.pendingCapture.startedAt) || 0
      // Firefox preserves extension storage across an update. A capture flag
      // left by the previous extension context must not suppress autofill of
      // an already complete address after the content script is reloaded.
      if (settings.autoFill && validSavedAddress(activeAddress) && isLocalAddress(activeAddress)) {
        await storageSet({ pendingCapture: null })
      } else if (startedAt && Date.now() - startedAt < CAPTURE_TTL) {
        showToast(`Режим записи: выберите ${LABELS[FIELD_ORDER[0]]} на странице.`, 'progress', 0)
        return
      } else {
        // An interrupted recording flow must not disable autofill forever.
        await storageSet({ pendingCapture: null })
      }
    }
    if (!settings.autoFill || !settings.activeAddressId) return
    // The active address may belong to another region: use the first address
    // saved on this site instead.
    const pageAddress = isLocalAddress(activeAddress)
      ? activeAddress
      : settings.addresses.find((item) => isLocalAddress(item) && validSavedAddress(item))
    if (validSavedAddress(pageAddress)) fillAddress(pageAddress)
  }

  // Banner handling and address filling intentionally run as two independent
  // flows. A delayed/missing modal must never postpone or cancel autofill.
  try {
    startAttentionBannerCloser()
  } catch {
    // The address flow below continues even if the site's modal changes.
  }
  listenForSiteAnswers()
  initialize().catch(() => {})
})()
