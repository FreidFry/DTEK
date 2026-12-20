// Runs in the page's MAIN world at document_start. It observes the site's own
// getHomeNum requests (made when a visitor picks an address) and forwards the
// answer to the isolated content script, so the extension doesn't need to send
// a duplicate request of its own.
(() => {
  'use strict'

  if (window.__dtekAddressInterceptor) return
  window.__dtekAddressInterceptor = true

  const SOURCE = 'dtek-address-extension'
  const HISTORY_LIMIT = 5
  const history = []

  function bodyToParams(body) {
    try {
      if (body == null) return null
      if (typeof body === 'string') return new URLSearchParams(body)
      if (body instanceof URLSearchParams) return body
      if (body instanceof FormData) {
        const params = new URLSearchParams()
        for (const [key, value] of body.entries()) {
          if (typeof value === 'string') params.append(key, value)
        }
        return params
      }
    } catch {
      // Unknown body type: not a request we are interested in.
    }
    return null
  }

  function isAjaxUrl(url) {
    try {
      return /\/ajax\/?$/.test(new URL(String(url), location.href).pathname)
    } catch {
      return false
    }
  }

  function parseHomeNumRequest(body) {
    const params = bodyToParams(body)
    if (!params || params.get('method') !== 'getHomeNum') return null
    const fields = {}
    for (let index = 0; index < 20; index += 1) {
      const name = params.get(`data[${index}][name]`)
      if (name == null) break
      fields[name] = params.get(`data[${index}][value]`) ?? ''
    }
    return fields
  }

  function readSchedule() {
    try {
      // A top-level const/let of the site, so it is not a property of window.
      const schedule = typeof DisconSchedule === 'undefined' ? null : DisconSchedule
      if (!schedule) return null
      return JSON.parse(JSON.stringify({ preset: schedule.preset ?? null, fact: schedule.fact ?? null }))
    } catch {
      return null
    }
  }

  function publish(fields, responseText) {
    let response
    try {
      response = JSON.parse(responseText)
    } catch {
      return
    }
    if (!response || typeof response !== 'object') return
    const message = { source: SOURCE, type: 'getHomeNum', fields, response, schedule: readSchedule() }
    history.push(message)
    if (history.length > HISTORY_LIMIT) history.shift()
    window.postMessage(message, location.origin)
  }

  // The content script starts at document_idle and may miss early answers:
  // replay the recent ones when it announces itself.
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return
    const data = event.data
    if (!data || data.source !== SOURCE || data.type !== 'ready') return
    for (const message of history) window.postMessage(message, location.origin)
  })

  const originalOpen = XMLHttpRequest.prototype.open
  const originalSend = XMLHttpRequest.prototype.send

  XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
    try {
      this.__dtekRequest = { method: String(method).toUpperCase(), url }
    } catch {
      // Never break the page's own request.
    }
    return originalOpen.call(this, method, url, ...rest)
  }

  XMLHttpRequest.prototype.send = function send(body) {
    try {
      const request = this.__dtekRequest
      if (request?.method === 'POST' && isAjaxUrl(request.url)) {
        const fields = parseHomeNumRequest(body)
        if (fields) {
          this.addEventListener('load', () => {
            try {
              if (this.status < 200 || this.status >= 300) return
              const type = this.responseType
              if (type === '' || type === 'text') publish(fields, this.responseText)
              else if (type === 'json') publish(fields, JSON.stringify(this.response))
            } catch {
              // Ignore: the page keeps working without the extension.
            }
          })
        }
      }
    } catch {
      // Never break the page's own request.
    }
    return originalSend.call(this, body)
  }

  const originalFetch = window.fetch
  if (typeof originalFetch === 'function') {
    window.fetch = function fetch(input, init) {
      const promise = originalFetch.apply(this, arguments)
      try {
        const url = input instanceof Request ? input.url : input
        const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
        const fields = method === 'POST' && isAjaxUrl(url) ? parseHomeNumRequest(init?.body) : null
        if (fields) {
          promise
            .then((response) => (response.ok ? response.clone().text() : null))
            .then((text) => {
              if (text != null) publish(fields, text)
            })
            .catch(() => {})
        }
      } catch {
        // Never break the page's own request.
      }
      return promise
    }
  }
})()
