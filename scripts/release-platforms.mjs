// Single source for staging, validation and Registry metadata. Workflow matrix
// parity is checked by test/release_packaging.test.js.
export const releasePlatforms = Object.freeze({
  codex: Object.freeze(["macos-arm64", "macos-x64", "windows-x64", "linux-x64"]),
  dot: Object.freeze(["macos-arm64", "macos-x64", "windows-x64"]),
});

export function platformsFor(plugin) {
  if (!Object.hasOwn(releasePlatforms, plugin)) throw new Error("unsupported plugin");
  return releasePlatforms[plugin];
}
