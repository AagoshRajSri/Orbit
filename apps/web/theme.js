// Apply the local preference before the first paint, including on the vault screen.
try {
  if (globalThis.localStorage.getItem("orbit-theme") === "dark") {
    globalThis.document.documentElement.classList.add("dark");
  }
} catch {
  // Storage can be unavailable in restricted browser profiles.
}
