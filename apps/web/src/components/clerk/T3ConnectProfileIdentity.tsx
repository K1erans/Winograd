import { useUser } from "@clerk/react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { ProfileIdentityView } from "../settings/ProfileIdentityView";

/** The signed-in T3 Connect account, or the anonymous identity when there is none. */
export function T3ConnectProfileIdentity() {
  if (!hasCloudPublicConfig()) return <ProfileIdentityView />;

  return <ConfiguredT3ConnectProfileIdentity />;
}

function ConfiguredT3ConnectProfileIdentity() {
  const { isLoaded, isSignedIn, user } = useUser();

  if (!isLoaded || !isSignedIn) return <ProfileIdentityView />;

  return (
    <ProfileIdentityView
      name={user.fullName ?? user.username ?? null}
      handle={user.username}
      imageUrl={user.hasImage ? user.imageUrl : null}
    />
  );
}
