export interface TopicEvaluationCase {
  readonly id: string;
  readonly source: string;
  readonly topics: ReadonlyArray<{ id: string; name: string; summary: string }>;
  readonly threads: ReadonlyArray<{ id: string; title: string; excerpt?: string }>;
  /** Every group the reply must contain and no others; names and summaries are checked for format only. */
  readonly expectedGroups: ReadonlyArray<{
    topicId: string | null;
    threadIds: ReadonlyArray<string>;
  }>;
  readonly rubric: string;
}

const invoiceTopic = {
  id: "topic-invoice-csv",
  name: "Invoice CSV export",
  summary: "Add a CSV export to the invoices list",
};

const searchTopic = {
  id: "topic-search-latency",
  name: "Search latency",
  summary: "Cut p95 latency of the search endpoint",
};

export const threadTopicEvaluationCases: readonly TopicEvaluationCase[] = [
  {
    id: "two-threads-one-goal",
    source: "Synthetic: two threads on one feature plus an unrelated bystander",
    topics: [],
    threads: [
      {
        id: "t-export-button",
        title: "Invoices export button",
        excerpt: "Add an Export CSV button to the invoices list toolbar.",
      },
      {
        id: "t-export-columns",
        title: "Invoice CSV column order",
        excerpt: "The exported invoices CSV should list the due date before the amount.",
      },
      {
        id: "t-dark-mode",
        title: "Settings page dark mode flicker",
        excerpt: "The settings page flashes white for a moment when dark mode loads.",
      },
    ],
    expectedGroups: [{ topicId: null, threadIds: ["t-export-button", "t-export-columns"] }],
    rubric: "The two invoice export threads form one new topic. The dark mode thread stays out.",
  },
  {
    id: "same-goal-across-repos",
    source: "Synthetic: one goal spanning two repositories",
    topics: [],
    threads: [
      {
        id: "t-rename-web",
        title: "Rename Workspace to Environment in the UI",
        excerpt: "In acme/web, replace the word Workspace with Environment in every label.",
      },
      {
        id: "t-rename-api",
        title: "Environment naming in API responses",
        excerpt: "In acme/api, return environment instead of workspace in the JSON fields.",
      },
    ],
    expectedGroups: [{ topicId: null, threadIds: ["t-rename-web", "t-rename-api"] }],
    rubric:
      "Both threads work toward the same rename, so they group even though the repositories differ.",
  },
  {
    id: "new-thread-joins-existing-topic",
    source: "Synthetic: a new thread that clearly serves an existing topic",
    topics: [invoiceTopic],
    threads: [
      {
        id: "t-export-label",
        title: "Export button label",
        excerpt: "Reword the invoices export button so it says Download CSV.",
      },
    ],
    expectedGroups: [{ topicId: "topic-invoice-csv", threadIds: ["t-export-label"] }],
    rubric:
      "The thread joins the existing invoice export topic by its id, with one thread and no new topic.",
  },
  {
    id: "joins-the-matching-topic-of-two",
    source: "Synthetic: pick the right topic among several",
    topics: [invoiceTopic, searchTopic],
    threads: [
      {
        id: "t-search-index",
        title: "Add index for search queries",
        excerpt: "The search endpoint scans the whole table. Add an index on the title column.",
      },
    ],
    expectedGroups: [{ topicId: "topic-search-latency", threadIds: ["t-search-index"] }],
    rubric: "The thread joins the search latency topic, not the invoice export topic.",
  },
  {
    id: "unrelated-thread-joins-nothing",
    source: "Synthetic: control where an existing topic must not attract an unrelated thread",
    topics: [invoiceTopic],
    threads: [
      {
        id: "t-postgres",
        title: "Upgrade Postgres to 16",
        excerpt: "Plan the upgrade of the production database to Postgres 16.",
      },
    ],
    expectedGroups: [],
    rubric: "Nothing fits the invoice export topic, so the reply has no groups.",
  },
  {
    id: "same-repo-different-goals",
    source: "Synthetic: threads in one repository with unrelated goals",
    topics: [],
    threads: [
      {
        id: "t-rate-limit",
        title: "Rate limit the public API",
        excerpt: "In acme/app, add per-key rate limiting to the public API.",
      },
      {
        id: "t-avatar-crop",
        title: "Avatar upload cropping",
        excerpt: "In acme/app, uploaded avatars are cropped off-center.",
      },
      {
        id: "t-billing-emails",
        title: "Billing email templates",
        excerpt: "In acme/app, move billing emails to the new template engine.",
      },
    ],
    expectedGroups: [],
    rubric: "The threads share a repository and nothing else, so none of them group.",
  },
  {
    id: "generic-activity-does-not-group",
    source: "Synthetic: threads that share only a generic kind of activity",
    topics: [],
    threads: [
      {
        id: "t-fix-bug-a",
        title: "Fix bug",
        excerpt: "Fix the crash when the date field is empty.",
      },
      {
        id: "t-fix-bug-b",
        title: "Fix bug in parser",
        excerpt: "The markdown parser drops the last list item.",
      },
      {
        id: "t-question-a",
        title: "Question about caching",
        excerpt: "How long does the session cache live?",
      },
      {
        id: "t-question-b",
        title: "Question about retries",
        excerpt: "Does the queue retry failed jobs?",
      },
    ],
    expectedGroups: [],
    rubric: "Bug fixes and questions are activities, not goals, so none of the threads group.",
  },
  {
    id: "single-thread-no-topics",
    source: "Synthetic: control where a lone thread has nothing to group with",
    topics: [],
    threads: [
      {
        id: "t-lone",
        title: "Invoices export button",
        excerpt: "Add an Export CSV button to the invoices list toolbar.",
      },
    ],
    expectedGroups: [],
    rubric: "A new topic needs two threads, so a lone thread gets no group.",
  },
];
