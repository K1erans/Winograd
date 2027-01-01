import { TOPIC_NAME_MAX_LENGTH } from "@t3tools/contracts/threadTopics";
import { useGT } from "gt-react";
import { useState } from "react";

import { Input } from "../ui/input";
import { NestingDialog } from "./ProjectNestingDialogs";
import type { TopicDropPlan } from "./sidebarTopicMode.logic";
import { useGroupThreadsIntoTopic } from "./useGroupThreadsIntoTopic";

export type TopicGroupRequest = Extract<TopicDropPlan, { kind: "create" }>;

/** Names the topic a thread dropped on an ungrouped thread creates; nothing is written until submit. */
export function NameTopicGroupDialog(props: {
  readonly request: TopicGroupRequest;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { create } = useGroupThreadsIntoTopic();
  const [name, setName] = useState(props.request.name);
  const [pending, setPending] = useState(false);

  const submit = async () => {
    setPending(true);

    const created = await create(props.request.environmentId, {
      threadIds: props.request.threadIds,
      name: name.trim(),
    });

    setPending(false);

    if (created) props.onClose();
  };

  return (
    <NestingDialog
      title={gt`Name this group`}
      description={gt`The two threads become a new topic.`}
      formId="name-topic-group-form"
      pending={pending}
      canSubmit={name.trim().length > 0}
      submitLabel={pending ? gt`Creating…` : gt`Create group`}
      onSubmit={() => void submit()}
      onClose={props.onClose}
    >
      <Input
        aria-label={gt`Topic name`}
        placeholder={gt`Topic name`}
        value={name}
        maxLength={TOPIC_NAME_MAX_LENGTH}
        autoFocus
        disabled={pending}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setName(event.target.value)}
      />
    </NestingDialog>
  );
}
