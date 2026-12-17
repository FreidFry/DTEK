# DTEK Address: build from source

The popup (`index.html`, `src/App.vue`) and settings page (`settings.html`, `src/Settings.vue`)
are written in Vue 3 + TypeScript and bundled with Vite. `public/content.js`,
`public/interceptor.js` and `public/manifest.json` are copied to the package as is.

## Requirements

- Node.js 22.18+ or 24.12+ (see `engines` in `package.json`), npm 10+
- `zip` (Linux/macOS)

## Steps

```bash
npm ci
npm run build:package
```

- `dist/` is the extension exactly as submitted.
- `artifacts/dtek-address-extension.zip` is `dist/` packed for AMO.
