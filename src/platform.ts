// Firefox for Android (and Chromium forks on Android) open the extension popup
// as a full-screen page instead of an 800×600 panel. Mark the document before
// the app mounts so the mobile layout applies from the first paint.
export const isMobile = /Android|Mobile/i.test(navigator.userAgent)

export function markPlatform() {
  document.documentElement.classList.toggle('is-mobile', isMobile)
}
