# Thread topics

Checks how the topic grouping prompt sorts threads. The server sends it a few recent threads, each with an id, a title and an optional excerpt, plus the topics that already exist. The model returns groups, and the server applies them. This eval sends made-up threads through the real prompt and the real Codex text generator, then grades the groups in code.

## Run

```sh
cd evals
pnpm thread-topics --model <codex model> --out runs/topics
pnpm thread-topics --model <codex model> --out runs/topics-new --baseline runs/topics/results.json
```

- It uses your local Codex login, like the server does.
- `--samples <n>` sets the samples per case. The default is 3.
- `--case <id>` limits the run to one case. Repeat the flag for more cases.
- Start with `--case two-threads-one-goal --samples 1` to check your setup.
- A run writes `results.json` (groups, failures and latency for each sample) and `summary.md` (pass counts per case and the failed samples).
- A case fails when half or more of its samples fail. Compare against a baseline from the same model.

The default run makes 24 short model calls, three for each of the eight cases.

## What a case checks

Each case lists the threads and topics the prompt receives, and the groups the reply must contain. The grader requires exactly those groups. It ignores their names and summaries except for format: a name has one to four words and no trailing punctuation, and a summary has fewer than 100 characters. The grader is plain logic. `grade.test.ts` tests it, and CI runs that test.

Four cases are controls where the right answer is no groups: an unrelated thread next to an existing topic, a lone thread, threads that share only a repository, and threads that share only a generic activity such as "Fix bug". They catch a prompt that groups too eagerly.

## Add a case

Add an entry to `cases.ts` with an `id`, a `source`, the `topics` and `threads`, the `expectedGroups`, and a `rubric` that says what the right grouping is and why. Use `/home/user` and `acme/app` for anything that looks like a path or repository. Add the case before you change the prompt, and check that it fails on the old prompt.
