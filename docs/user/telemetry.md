# Diagnostics and privacy

Winograd sends no product analytics. Nothing about your usage is reported to the Winograd project.

Two kinds of diagnostics exist, and both go only to a T3 Connect relay or OTLP endpoint that **your build was configured with**. A build with no relay configured (the default; see `.env.example`) sends neither:

- **Relay connection traces**: connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames).
- **Mobile crash reports and traces**: sent by the mobile app to the configured relay.

Prompts, responses, file contents, and credentials are never included. [Agent feedback](#agent-feedback) reports stay on your machine.

## Turn diagnostics off

- **Server / CLI**: Set `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` before starting (`DO_NOT_TRACK=1` takes precedence). CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`) disable them by default unless `T3CODE_TELEMETRY_ENABLED=true`. `T3CODE_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED` also stop relay traces.
- **Desktop app**: Export `T3CODE_TELEMETRY_ENABLED=false` or `DO_NOT_TRACK=1` in your shell profile (macOS/Linux) or user environment variables (Windows) and restart.
- **Managed policy**: Administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) to stop relay traces and crash reports for servers and desktop apps.
- **Mobile app**: Toggle **Send crash reports** and **Send connection traces** separately in **Settings → About → Diagnostics**.

## Agent feedback

Ask your agent to report a Winograd bug or missing capability. Reports are written to this machine only and are never sent anywhere. Choose the mode in **Settings → Maintenance → Agent feedback**.

- **When I ask** (default) shows you a report as an interactive card when you ask for one.
- **Off** disables feedback tools and `t3 feedback`.
- **Automatic** also lets agents write reports about Winograd tool failures on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. List the reports on this machine with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of diagnostics—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from T3 Code telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
