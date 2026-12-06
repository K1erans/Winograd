import { expect, it, vi } from "vite-plus/test";
import type { NavigationAction, NavigationContainerRef } from "@react-navigation/native";

vi.mock("@react-navigation/native", () => ({
  createNavigationContainerRef: () => ({
    // SAFETY: widens an initial value to the type later writes use, which is always sound.
    current: null as { isReady(): boolean } | null,
    isReady() {
      return this.current?.isReady() ?? false;
    },
    // SAFETY: widens an initial value to the type later writes use, which is always sound.
    dispatched: [] as Array<NavigationAction>,
    dispatch(action: NavigationAction) {
      this.dispatched.push(action);
    },
    getRootState: () => ({ key: "root" }),
  }),
}));

const { attachRootNavigation, flushRootNavigationQueue, whenRootNavigationReady } =
  await import("./rootNavigation");

function fakeContainer() {
  // SAFETY: rootNavigation only calls isReady() on an attached container in these tests.
  return { isReady: () => true } as NavigationContainerRef<ReactNavigation.RootParamList>;
}

it("holds navigation until the container is ready, then runs it once", () => {
  const navigate = vi.fn();

  const failing = vi.fn(() => {
    throw new Error("unknown route");
  });

  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  whenRootNavigationReady(failing);
  whenRootNavigationReady(navigate);
  expect(navigate).not.toHaveBeenCalled();

  const detach = attachRootNavigation(fakeContainer());
  flushRootNavigationQueue();
  flushRootNavigationQueue();
  expect(failing).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledOnce();
  expect(logged).toHaveBeenCalledOnce();

  whenRootNavigationReady(navigate);
  expect(navigate).toHaveBeenCalledTimes(2);
  detach();
  logged.mockRestore();
});
