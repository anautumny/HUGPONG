# Idle spike follow-up — 17 November 2026

## Findings before the additional application changes

The screenshots show intermittent database-wide read/write bursts while the user reports no interaction. They do not identify callers or prove a continuous per-minute rate. Historical Cloud Monitoring and Data Access log queries still lack permission, so the complete 51K total and every plotted operation remain unattributed.

A bounded read-only metadata probe issued four Firestore queries, capped at 22 returned documents. It returned 15 documents plus an empty notification queue result; the probe itself consumes reads. It initialized no application, subscriptions, timers, or mutation services, and did not write production records. No user names, identifiers, session bodies, phone numbers, credentials, or notification tokens were saved. Evidence: `output/firestore-idle-metadata-2026-11-17.json`.

Observed metadata, converted from UTC to Asia/Manila:

- A Web session record was saved at **1:09:48 AM**, near the screenshot's 1:10–1:11 spike.
- A Web activity telemetry record was saved at **1:20:37 AM**, near another screenshot spike. This confirms automated/client activity is reaching the database even without a reported business action. It does not establish which request initiated all associated reads or writes.
- The pending notification-event query returned no records at the probe time. The three sampled delivery receipts were already confirmed, with the most recent send attempt on 16 November at 6:05 PM. This does not support a currently stuck notification queue; it does not prove the earlier queue was empty at every screenshot timestamp.

Code review then identified a reproducible dashboard amplification path: a terminal telemetry mutation publishes a `terminal-diagnostics` revision. The mounted Farm Manager dashboard runs its multi-endpoint loader. Once the two-minute navigation cache has expired, that loader requests all seven network-backed tiles, even though only telemetry changed. The former regression test exercised an immediate event while unrelated responses were still cached, so it missed the idle/expiry case.

A second defect: `saveSession` unconditionally cleared telemetry throttles during same-account session revalidation. Subsequent focus/visibility activity could report sooner than its existing hourly throttle. This is an amplification mechanism, not proof of the exact frequency in the historical chart.

These findings and proposed fixes were reported before the additional application code edits. No request-routing or authorization rules were weakened to suppress reads.

## Database / schema

No schema, index, security-rule, project, or data changes. No production mutations or cleanup jobs were run. Reads from required live account authorization, monitoring snapshots, session renewal and other legitimate work remain; zero background reads is not a release objective.

## Server / API / controllers

All authoritative endpoints, validation, record scope and mutations remain unchanged. Existing server caching and authentication TTLs are unchanged. The earlier local durable-alarm fix remains in the prepared patch: cold starts preserve an existing persistent alarm, while missing alarms and notification-producing mutations still schedule recovery.

## Web

- `subscribeToAuthenticatedLoader` passes the triggering revision's resource names to its loader. Loaders that do not opt in behave as before. In-flight follow-ups and invalidations during an error cooldown conservatively perform full revalidation. An authentication-generation change also forces a full load.
- `settleResourceReads` optionally associates each endpoint with a resource. A mounted dashboard reuses its already loaded, successful responses for unaffected resources, independently of the navigation cache's two-minute expiry. Failed or missing sources are always retried. Field/farm/cycle/operation groups stay coherent. Cold loads, focus recovery, reconnection, reset and session changes preserve complete refresh behavior.
- The Farm Manager, SRA and Super Admin dashboards opt into this selective refresh. Super Admin now explicitly listens for system-diagnostic changes; all dashboards listen for session changes.
- `saveSession` preserves the existing telemetry throttle when the same authenticated session preserves its read state. Login, account changes and logout still clear both telemetry and authenticated caches.
- The earlier matching Web/Mobile stream-backoff fix remains in the prepared patch.

## Mobile

Android already selects affected replica endpoints and ignores diagnostics-only events for its business replica, so no extra Mobile dashboard change was necessary. Its existing behavior remains covered by synchronization tests for all supported Mobile roles. The earlier local changes remain: the shared stream backoff and skipping duplicate initial/current-online replica loads. Those Mobile source changes require a newly built APK; the existing installed 1.1.3 APK is unchanged.

## Verification

Both new defects reproduced before the fixes:

| Isolated test | Before | After |
| --- | --- | --- |
| Farm Manager dashboard, 11 idle minutes, telemetry-only revision | Seven endpoint requests | One telemetry endpoint request |
| Five same-account session revalidations after login | Six telemetry-throttle resets including login | One reset for login; subsequent account change and logout each still reset |

These are deterministic request counts, not production document-read savings. The effect depends on dataset sizes, active dashboards, account/session activity and server cache state. The tests do not claim a percentage reduction in daily billed usage.

Additional tests cover selective refresh after cache expiry for all Web dashboard roles; full reload on session/reset/account/focus/reconnection boundaries; Super Admin diagnostic invalidation; coherent field graph refresh; retrying failed sources during an unrelated event; existing invalidation cooldowns; delayed responses; account isolation; notification permissions; offline drafts and outbox preservation; and Web/Mobile stream parity.

- Full server suite: **967 passed**, zero failures — `output/firestore-spike-server-2026-11-17.tap`.
- Full Web suite: **80 passed**, zero failures — `output/firestore-spike-web-2026-11-17.tap`.
- Web production build and local Worker bundle build passed — `output/firestore-spike-web-build-2026-11-17.txt`, `output/firestore-spike-worker-build-2026-11-17.txt`.
- Runtime-authority and client-binding audits returned zero findings; whitespace checks passed.
- Before-fix evidence: `output/firestore-spike-dashboard-before-2026-11-17.tap`, `output/firestore-spike-session-before-2026-11-17.tap`.

## Release scope and status

Prepared locally, not deployed. A Web/API release can deliver the new dashboard/session fixes, Web backoff and server alarm fix to the existing project without requiring an Android reinstall. The existing Android version benefits from the server alarm change but needs a new APK for its own backoff/startup changes. The Web build and Worker bundle are ready for deployment review; no signed APK was produced in this follow-up.

The user previously preferred keeping the deployed version before tomorrow's defense. Releasing this prepared patch changes that live version, so that choice remains explicit. After release, verify readiness, anonymous access rejection and the hosted asset version, then perform a short role-based smoke test and compare a settled idle interval. Do not perform a production stress test or promise that quota exhaustion is impossible.
