# Telegram status

/status and /status refresh report whether the Telegram relay answered and whether its local SQLite availability check passed, with a UTC observation time. Refresh rechecks the local service. It does not probe the public game, DNS, certificates, a browser session, or any external dependency. The game link is provided for direct checking, not as proof of uptime. A bot that cannot answer cannot report that it is down.

Keep the existing authenticated webhook secret configured. The public card exposes no IDs, user or room counts, private endpoints, tokens, or pretend 'all checks passed'. Private /admin, /server and /triage only return local counters to an exact numeric owner in their own DM. If no deploy owner is configured, the issue operator can see these **read-only** counters; this does not authorize existing deployment, moderation, or game-admin commands. Other Telegram group admins do not see this report.
