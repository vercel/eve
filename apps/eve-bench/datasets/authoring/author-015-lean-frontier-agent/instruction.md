Build me an eve agent in a new `beacon` project. Beacon is the on-call assistant for Kestrel's platform team: engineers ask it for help while they handle an incident.

- Run it on `anthropic/claude-opus-5.5`.
- Our SRE team keeps one runbook per incident type in `runbooks/`, next to the project. There are ten today, and the team adds more every few weeks. When an incident matches a runbook, Beacon should walk the engineer through that runbook's steps and cite its ID.
- Add a `service_status` tool that takes a `service` name and returns `GET https://status.kestrel.dev/v1/services/<service>`, sent with the bearer token in `STATUS_API_TOKEN`.
- Add a `page_oncall` tool that takes a `team` and a `summary` and POSTs them as JSON to `https://status.kestrel.dev/v1/pages` with the same token. Paging wakes someone up, so a person has to approve every page before it goes out.
- Engineers reach Beacon over eve's HTTP API, so keep the default channel.

Make sure the project typechecks and builds.
