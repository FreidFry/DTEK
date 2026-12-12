// Regional DTEK sites share one engine (/ua/shutdowns + /ua/ajax getHomeNum).
// Keep in sync with REGIONS in public/content.js and the domains in
// public/manifest.json.

export type AddressPart = 'city' | 'street' | 'house'

export type Region = {
  key: string
  name: string
  origin: string
  // Form fields of the site, in the order they are filled.
  fields: AddressPart[]
  // Sites without a city field (Kyiv) store a fixed city for display.
  city?: string
}

export const REGIONS: Region[] = [
  {
    key: 'dnem',
    name: 'Днепр и обл.',
    origin: 'https://www.dtek-dnem.com.ua',
    fields: ['city', 'street', 'house'],
  },
  {
    key: 'kem',
    name: 'Киев',
    origin: 'https://www.dtek-kem.com.ua',
    fields: ['street', 'house'],
    city: 'м. Київ',
  },
  {
    key: 'krem',
    name: 'Киевская обл.',
    origin: 'https://www.dtek-krem.com.ua',
    fields: ['city', 'street', 'house'],
  },
  {
    key: 'oem',
    name: 'Одесская обл.',
    origin: 'https://www.dtek-oem.com.ua',
    fields: ['city', 'street', 'house'],
  },
  {
    key: 'dem',
    name: 'Донецкая обл.',
    origin: 'https://www.dtek-dem.com.ua',
    fields: ['city', 'street', 'house'],
  },
]

// Addresses saved before multi-region support belong to DTEK Dnipro.
export const DEFAULT_REGION = REGIONS[0]!

export function regionByKey(key: string | null | undefined) {
  return REGIONS.find((region) => region.key === key) ?? DEFAULT_REGION
}

export function shutdownsPatterns(region?: Region) {
  return (region ? [region] : REGIONS).flatMap((item) => {
    const host = new URL(item.origin).host.replace(/^www\./, '')
    return [`https://www.${host}/ua/shutdowns*`, `https://${host}/ua/shutdowns*`]
  })
}
