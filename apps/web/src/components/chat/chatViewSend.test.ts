import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { draftSendInFlightAtom, draftSendState } from "./chatViewSend";

it("releasing a route's send in flight notifies the views waiting on it", () => {
  const routeKey = "route-send-in-flight-release";
  const sendInFlight = draftSendState(routeKey).sendInFlight;
  const seen: boolean[] = [];

  const unsubscribe = appAtomRegistry.subscribe(draftSendInFlightAtom(routeKey), (value) =>
    seen.push(value),
  );

  sendInFlight.current = true;
  sendInFlight.current = false;
  unsubscribe();

  // A work-locally resend waits on this flag; without the release it stays armed.
  expect(seen).toEqual([true, false]);
  expect(draftSendState(routeKey).sendInFlight.current).toBe(false);
  expect(draftSendState("another-route").sendInFlight.current).toBe(false);
});
