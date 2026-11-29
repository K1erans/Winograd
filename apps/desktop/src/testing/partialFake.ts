/** Builds a test double from only the members the code under test exercises. */
export function partialFake<Service extends object>(stub: Partial<Service>): Service {
  // SAFETY: callers pass a fake only where the code under test reads just the members it provides.
  return stub as Service;
}
