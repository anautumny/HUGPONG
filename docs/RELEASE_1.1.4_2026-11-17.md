# HUGPONG 1.1.4 — release preparation

Status: preparing a combined Web/API and signed Android update. Not published or deployed.

## Database / schema

No project, schema, index, rule or business-record changes. No live data deletion, migration or cleanup execution is part of this release.

## Server / API

Preserve an existing durable notification/retention alarm after Worker eviction instead of advancing it and querying the queue unnecessarily. Missing alarms and actual notification-producing mutations retain prompt recovery. Authentication, RBAC, authorization TTLs, notification eligibility, canonical validation and writes remain unchanged.

## Web

Keep exponential reconnect backoff when a stream opens then immediately closes; stable streams restore fast recovery. Mounted dashboards refresh only changed resources even after their navigation cache expires, preserving coherent field graphs, error retries and full reloads at session/reset/account/focus/reconnection boundaries. Same-account session revalidation preserves the hourly telemetry throttle. Login, account changes and logout still reset it.

## Mobile

Apply the identical stream-backoff fix and avoid a duplicate complete replica refresh from the synchronous initial online callback. Actual offline-to-online transitions, foreground and missed-revision catch-up remain. Offline drafts/outbox and complete histories are preserved. Version 1.1.4 keeps `com.hugpong.app` and must use the existing release certificate so installation updates 1.1.3 without uninstalling or clearing local storage.

## Verification and release limits

The full local release gate passed 967 server tests and 80 Web tests, configuration/secret/runtime-authority/client-binding checks, Web production build and Android Expo production bundle export. Evidence: `output/release-1.1.4-verification.txt`. The bounded metadata investigation and before/after request reproductions are documented in `FIRESTORE_IDLE_SPIKE_FIX_2026-11-17.md` and `FIRESTORE_READ_INVESTIGATION_2026-11-17.md`.

A telemetry-only Farm Manager dashboard update after 11 idle minutes made seven endpoint requests before the fix and one after it in an isolated fixture. These are request counts, not production document-read savings or attribution of the entire 51K historical total. Remaining live authorization, data loading and periodic work still consume reads. This release cannot guarantee a daily quota will never be exceeded.

The existing Expo account is on Free with 4 of 15 Android builds used at the read-only check. Build/archive validation and signed APK installation/launch checks must finish before publication. Website download metadata stays on the verified 1.1.3 artifact until the new signed artifact is ready. No Firebase or Expo paid upgrade is part of this work.
