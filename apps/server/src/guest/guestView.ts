import type {
  GuestShareView,
  GuestThreadModel,
  OrchestrationV2AppThread,
  ServerProvider,
} from "@t3tools/contracts";
import type * as Types from "effect/Types";

/** The thread's model as the owner's composer labels it, from the configured providers. */
export function guestThreadModel(
  selection: OrchestrationV2AppThread["modelSelection"],
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>,
): GuestThreadModel {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);

  const guestModel: Types.Mutable<GuestThreadModel> = {
    driver: provider?.driver ?? null,
    name: model?.name ?? selection.model,
  };

  if (model?.shortName !== undefined) guestModel.shortName = model.shortName;

  if (model?.subProvider !== undefined) guestModel.subProvider = model.subProvider;

  return guestModel;
}

/** The share as its guest sees it, or null before the guest has joined. */
export function guestShareView(
  thread: OrchestrationV2AppThread,
  model: GuestThreadModel,
): GuestShareView | null {
  const share = thread.guestShare;

  if (!share || share.guestName === null) return null;

  return {
    shareId: share.id,
    title: thread.title,
    guestName: share.guestName,
    expiresAt: share.expiresAt,
    messages: share.messages,
    model,
  };
}
