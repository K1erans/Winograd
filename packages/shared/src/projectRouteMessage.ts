import { PROJECT_ROUTE_MESSAGE_MAX_LENGTH } from "@t3tools/contracts/project";

/** The text Jev reads: the message trimmed and cut to the limit, or null when there is none to read. */
export function projectRouteMessage(text: string): string | null {
  let message = text.trim();

  if (message.length > PROJECT_ROUTE_MESSAGE_MAX_LENGTH) {
    message = message.slice(0, PROJECT_ROUTE_MESSAGE_MAX_LENGTH);
    const last = message.charCodeAt(message.length - 1);

    // A cut between the halves of a surrogate pair would leave half a character.
    if (last >= 0xd800 && last <= 0xdbff) message = message.slice(0, -1);
    message = message.trimEnd();
  }

  return message === "" ? null : message;
}
