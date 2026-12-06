import { Predicate } from "effect";
import { afterEach, assert, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();

  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow() {
  const localStorage = createLocalStorageStub();

  const testWindow = { localStorage };

  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);

  return testWindow;
}

function thrownBy(run: () => void) {
  try {
    run();
  } catch (cause) {
    return cause;
  }

  return undefined;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it.each(['{"wordWrap":"invalid"}'])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("t3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      const error = thrownBy(readBrowserClientSettings);
      assert.isTrue(Predicate.isTagged(error, "LocalStorageOperationError"));
      expect(error).toMatchObject({
        operation: "decode",
        storageKey: "t3code:client-settings:v1",
      });
      expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(value);
    },
  );
});
