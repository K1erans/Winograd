import { AssetResource } from "@t3tools/contracts";

const [, , , AttachmentResource, , , NativeAppIconResource] = AssetResource.members;

// The server validates resource fields; skipping checks keeps a bad field a failed request, not a throw.
const UNCHECKED = { disableChecks: true } as const;

export function attachmentResource(
  input: Omit<typeof AttachmentResource.Type, "_tag">,
): typeof AttachmentResource.Type {
  return AttachmentResource.make(input, UNCHECKED);
}

export function nativeAppIconResource(
  input: Omit<typeof NativeAppIconResource.Type, "_tag">,
): typeof NativeAppIconResource.Type {
  return NativeAppIconResource.make(input, UNCHECKED);
}
