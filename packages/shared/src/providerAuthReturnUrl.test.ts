import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["t3code", "t3code-dev"])(
    "returns to %s Welcome and the selected settings instance",
    (scheme) => {
      expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
    },
  );
  it("returns to a loopback web app", () => {
    expect(providerAuthReturnUrl("http://localhost:5733/welcome#agents:machine-id")).toBe(
      "http://localhost:5733/welcome#agents:machine-id",
    );
  });
  it("returns to a hosted web app only when a builder configured its origin", () => {
    const url = "https://hosted.example.test/welcome#agents:machine-id";
    expect(providerAuthReturnUrl(url)).toBeUndefined();
    expect(providerAuthReturnUrl(url, "https://other.example.test")).toBeUndefined();
    expect(providerAuthReturnUrl(url, "https://hosted.example.test")).toBe(url);
  });
  it.each([
    "t3code://attacker/welcome",
    "t3code://app/welcome/../evil",
    "https://attacker.example/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
