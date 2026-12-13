# Telegram status

/status and /status refresh report whether the Telegram relay answered and whether its local SQLite availability check passed, with a UTC observation time. Refresh rechecks the local service. It does not probe the public game, DNS, certificates, a browser session, or any external dependency. The game link is provided for direct checking, not as proof of uptime. A bot that cannot answer cannot report that it is down.

Keep the existing authenticated webhook secret configured. The public card exposes no IDs, user or room counts, private endpoints, tokens, or pretend 'all checks passed'. Private /admin, /server and /triage only return local counters to an exact numeric owner in their own DM. If no deploy owner is configured, the issue operator can see these **read-only** counters; this does not authorize existing deployment, moderation, or game-admin commands. Other Telegram group admins do not see this report.

## Deployment guard

The live recovery relay uses a system service; the old backend CI publisher manages different user services. Backend publication is gated by `TF_BACKEND_AUTODEPLOY_APPROVED=true`. Keep it unset until the deploy identity, live service and rollback path have been reconciled and tested. Manual workflow dispatch is gated too. Do not set it to push through a failed check. A change confined to the backend source and Telegram documentation should not publish the static site. Manual website publishing and pushes that include public assets remain connected to their existing workflow.

## Owner-only provider setup

Send `/setup` in the private Telegram chat that matches the existing numeric `TELEGRAM_DEPLOY_OWNER_ID`. The route requires a configured webhook secret and does not use the issue operator, reporter, username, or group-admin privileges. If the owner ID is missing, the command stays silent. Groups and forwarded setup messages never receive a setup response.

The reply lists whether Gemini and OpenRouter are configured locally and links to their official portals and Gateway. It does not check a provider, change routing, add keys, or grant access to personal tools. Always create, revoke, and store keys outside Telegram. The command rejects any supplied arguments without quoting them or handing them to lookback, moderation, or AI.
