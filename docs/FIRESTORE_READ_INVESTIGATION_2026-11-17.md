# Firestore read investigation — 17 November 2026

## Pre-change findings and proposed fixes

Reported usage: 51K reads over the last 24 hours; installed Android version confirmed as 1.1.3. Findings were reported to the user before modifying application code. No deployment, data deletion, migration, production workload simulation, or collection inventory was performed.

### Evidence and attribution limits

The configured production service account returned HTTP 403 for Cloud Monitoring document-read/API metrics and existing Firestore Data Access logs. Evidence: `output/firestore-read-evidence-2026-11-17.json`; the probe reads monitoring/logging APIs only. Therefore neither the exact historical cause nor a measured ranking by function/collection can be established from the 51K total. The table below ranks amplification potential from source, not observed production consumption. Collection sizes, active connections, proxy disconnect frequency, and API request counts are unavailable. A rolling 24-hour total includes earlier releases and development/administrative traffic using the same project.

Source HEAD before changes: `45c5d010`. Previous fixes were recorded deployed on 16 November: `96e80a0c` preserves Worker caches on reconnect and `650e6bd7` reuses audit-lock projections and unchanged Web revisions. Those are existing protections, not new findings or new fixes. Their earlier read amplification can contribute to a window spanning deployment, but cannot be apportioned retrospectively here.

### Confirmed code mechanisms

| Priority / condition | Functions and collections | Source behavior before these changes | Proposed minimal fix |
| --- | --- | --- | --- |
| High amplification when connections flap | Web/Mobile `createChangeStream`; server `requireAuth`, `resolveAccountAssignments`, `FirestoreSessionStore.get`; `users`, `fields`, `block_farms`, `server_sessions` | Any received chunk resets reconnect attempts, including the opening reset frame. Repeated open-frame-EOF connections therefore retry at about one second forever. Authorization/session caches reduce some DB calls, but churn continues without interaction. | Reset retry attempts only after a stream stays open for 45 seconds. Preserve automatic retries, 30-second cap, heartbeats, reset processing, and live reauthorization. Apply identical transport code to both clients. |
| High volume per complete reload | Mobile `listenToCloudSync` / `fetchOperationPages`; server `listOperationPage`, `getOperationActorScope`, `auditLockEntries`; `operation_logs`, `fields`, `block_farms`, `audit_reports` | Mobile loads all authorized operation pages for complete offline/analytics data. Every page resolves field scope; report pointers are already shared for 60 seconds. A change/reset or cold load repeats required records; pagination bounds requests, not the sum when all pages are loaded. | Eliminate redundant initial/repeated-online refresh triggers; keep complete histories, live scope checks, report invalidation and outbox behavior. Do not truncate results or add a new replication architecture before defense. |
| Confirmed redundant Mobile triggers | Mobile `subscribeToNetwork` and `listenToCloudSync` | Subscription synchronously invokes its callback with current online state while an initial refresh is already starting; another forced refresh is queued. Further online-to-online reports also force full refreshes. Foreground and stream-reset catch-up can overlap as well. | Only the actual offline-to-online transition requests a network recovery refresh. Keep foreground refresh and stream-reset catch-up conservative; deduplicating those safely needs applied-revision coordination. |
| Avoidable work after Worker cold starts | `createDurableRuntimeTasks.initialize` / `wake` / `nextEvent`; `notification_events` | Initialization always advances the persistent alarm to one second even when a valid cleanup/delivery alarm already exists. The early drain runs a minimum queue query. Hydration also reads `system_metadata/realtime_revisions`. | Keep an existing durable alarm; schedule recovery only when none exists. Keep mutation pre-arming, delivery retries, leases and cleanup deadlines. Hydration remains unchanged. |
| High volume on SRA directory/reference reloads | `/api/users`, `resolveDirectoryAssignmentsFromDatabase`, `/api/crop-cycles`, `/api/fields`, `/api/block-farms`; `users`, `fields`, `block_farms`, `crop_cycles`, `terminal_diagnostics` | SRA directory/cycle/field paths intentionally load the authorized district dataset; directory limit=50 does not paginate the SRA branch. Area totals and assignments cause additional scoped reads. | Document remaining cost. Retain completeness and RBAC. Cursor conversion or summaries require corresponding client work and stronger production evidence; defer larger changes. |
| Remaining idle-view costs | `buildAgriculturalMonitor`, `buildSystemMonitor`, notification inbox/subscription/state readers; `terminal_diagnostics`, `users`, `fields`, `block_farms`, `notification_events`, `notification_subscriptions`, `notification_states` | Monitoring views refresh every ten minutes while visible; notification reconnect/reset refreshes read eligibility and per-item state. Notifications deliberately bypass response caching. | Keep correctness and recipient checks; do not label these duplicate Firestore listeners. Check actual endpoint rates before changing live notification/monitoring behavior. |

### Full-stack review

- **Database / schema:** no schema/index/rule changes. All authoritative mutations stay in Firestore via the API. Admin SDK requests are server reads; client security-rule dependent reads are not an explanation for API reads. No direct Firestore data listeners/queries were found in active Web or Mobile application services.
- **Server / API / controllers:** authorization runs before scoped response caching. Account TTL remains 15 seconds, assignment TTL 60 seconds, session read TTL 30 seconds. No-cache bypass remains. The Worker uses one canonical Durable Object and no Firestore snapshot listener; Node uses one revision-document listener plus one bounded pending-notification listener per process. Node stream opens intentionally invalidate caches for multi-writer catch-up; another production-connected development server can incur reads independently. No new cron/continuous collection poll was found.
- **Web:** normal resource polling is disabled. One authenticated revision stream is owned by AuthContext, stops while hidden/offline and periodically reconnects for authorization. Heartbeats themselves do not query Firestore. Monitoring has a deliberate ten-minute timer; recovery dialogs poll every 30 seconds while open. Analytics use API data and local selectors, not independent Firestore collection listeners. Shared API reads coalesce duplicate identical authorized URLs.
- **Mobile:** one cloud-sync owner is guarded by restart generation and stopped in background/offline. Initial, foreground, actual reconnect and missed-revision catch-up retain full authorized datasets. Sync retries target failed resources and pending mutations persist in the outbox. Notification and screen subscribers are store/API subscribers, not extra Firestore listeners. Apply the same stream-backoff fix as Web plus the network-transition fix; a new Android build is needed for client changes, installed 1.1.3 does not update itself from source.

### Scale and interpretation

A full result of 500 documents loaded 100 times is 50,000 result reads before authorization, lookahead, related queries, retries or index costs. This is arithmetic, not an inventory or measurement of this database. Five continuously open clients reconnecting every five minutes produce about 1,440 authorization entries/day; each entry may require account/assignment/session reads after their short caches expire. That necessary overhead alone does not prove a 51K total. A healthy stable snapshot listener does not repeatedly bill an unchanged collection merely because time passes.

The existing six-hour retention job has twelve policies: about 48 minimum empty queries/day on a continuously resident instance, plus queue checks; actual expired records, cold starts and deliveries add costs. Thus an empty, stable cleanup schedule alone does not explain 51K. No cleanup job was executed during this audit.

Cloudflare `needsBackgroundWake` already excludes GET/HEAD/OPTIONS before checking price/user paths. A preliminary suspicion about GET-triggered wakeups was corrected before any routing change.

### Verification plan and remaining production evidence

Use isolated fixtures to reproduce short-lived stream churn, real reconnects, Mobile immediate subscription callbacks and cold-start alarm preservation. Run relevant synchronization, authentication/RBAC, notification, offline, Web and build checks. Tests must not generate production Firestore workload.

To finish historical attribution, use an operator with existing `monitoring.timeSeries.list` and Data Access log-view permissions to retrieve the same interval; no IAM change or logging enablement was performed. Compare QUERY/LOOKUP and API method counts, then correlate request/collection logs if retained. Aggregate Firestore metrics do not identify JavaScript callers. Cloudflare observability is currently disabled, so historic request correlation may be unavailable. Measure a settled idle interval separately from startup, foreground, navigation, uploads and console access. Do not claim a production savings percentage until measured after deployment and the Android update.

References: [Firestore billing](https://firebase.google.com/docs/firestore/pricing), [usage monitoring](https://firebase.google.com/docs/firestore/monitor-usage).

## Implementation and verification

Implemented the three minimal fixes described above. Production application changes total four files: identical Web/Mobile stream backoff, Mobile connectivity transition gating, and durable alarm initialization. No authentication, RBAC, cache TTL, Firestore query scope, notification recipient validation, local persistence, or outbox mutation path was changed.

All three behavioral regressions failed against the original application source, then passed after the fixes:

| Isolated scenario | Before | After |
| --- | --- | --- |
| Reset-frame/heartbeat then immediate EOF on both clients | Retry stays at 1,000 ms | Delays grow 1,000 / 2,000 / 4,000 / 8,000 / 16,000 / 30,000 ms, then remain capped; a sustained 45-second stream restores fast retry |
| Mobile synchronous initial-online callback | Two `/api/fields` and session loads | One startup load; repeated online reports add none; actual offline-to-online still reloads and reauthorizes |
| Worker recreation with existing durable deadline | Deadline advanced to one second | Twenty recreations preserve the deadline without a Firestore queue query; a missing alarm and an explicit mutation still schedule prompt recovery |

Unchanged revision suppression, stream disposal, authorization failures and normal automatic reconnect remain covered. The tests use in-memory data and fake clocks; their results do not establish production savings or production disconnect frequency. Source-call inventories are saved in `output/firestore-query-inventory-2026-11-17.txt` and `output/firestore-client-trigger-inventory-2026-11-17.txt` (collection references include administrative helper services as well as active routes).

Validation:

- 84 targeted synchronization/quota/operation/Worker tests passed.
- All 965 server tests passed across the full run and its one environment-blocked test rerun. All 79 Web tests passed across the full run and its two environment-blocked test-module reruns. The initial sandbox failures were AppData registry access for the local Worker emulator and esbuild workspace-path resolution; reruns outside that sandbox passed.
- Web production build, local Worker bundle build and Android Expo production export passed. Android export is a bundle check, not a signed installable APK.
- Runtime-authority and client-binding audits: zero findings. `git diff --check` passed.
- Evidence: `output/firestore-idle-before-2026-11-17.tap`, `output/firestore-idle-targeted-2026-11-17.tap`, `output/firestore-idle-server-2026-11-17.tap`, `output/firestore-idle-runtime-recheck-2026-11-17.tap`, `output/firestore-idle-web-2026-11-17.tap`, `output/firestore-idle-web-recheck-2026-11-17.tap`, and the `firestore-idle-*-build/recheck-2026-11-17.txt` build outputs.

**Rollout status:** local changes only. Nothing deployed, no APK published, and no live Firestore records changed. The installed 1.1.3 client still needs a new Android build to receive the Mobile fixes. Existing hosted/installed protections remain as documented in the earlier deployment reports. Exact attribution of the historical 51K reads remains unresolved because production metrics/log permissions were denied; do not present these local reproductions as proof that those defects generated all 51K reads.
