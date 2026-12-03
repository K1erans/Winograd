import { T } from "gt-react";
import { UserRoundIcon } from "lucide-react";

function initials(name: string): string {
  const letters = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase());

  return letters.join("");
}

export function ProfileIdentityView({
  name = null,
  handle = null,
  imageUrl = null,
}: {
  name?: string | null;
  handle?: string | null;
  imageUrl?: string | null;
}) {
  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <div className="grid size-24 place-items-center overflow-hidden rounded-full bg-primary text-3xl font-medium text-primary-foreground">
        {imageUrl ? (
          <img src={imageUrl} alt="" className="size-full object-cover" />
        ) : name ? (
          initials(name)
        ) : (
          <UserRoundIcon aria-hidden className="size-10" />
        )}
      </div>
      <div className="flex flex-col gap-0.5">
        <h2 className="text-xl font-semibold text-foreground">{name ?? <T>You</T>}</h2>
        {handle ? <p className="text-sm text-muted-foreground">@{handle}</p> : null}
      </div>
    </div>
  );
}
