/** Read once at startup. Only an explicit refresh can probe again. */
export function createStartupPermissionSnapshot<T> (read: () => T, unavailable: T) {
  let value = unavailable
  let initialized = false
  function refresh (): T {
    initialized = true
    try { value = read() } catch { value = unavailable }
    return value
  }
  return {
    initialize (): T { return initialized ? value : refresh() },
    refresh,
    get (): T { return value }
  }
}
