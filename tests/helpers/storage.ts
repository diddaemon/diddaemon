import type { DeviceStorage } from "../../src/client/device-store.ts";

/** A device storage over `items`, as a server or CLI passes in place of `localStorage`. */
export function mapStorage(items = new Map<string, string>()): DeviceStorage {
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}
