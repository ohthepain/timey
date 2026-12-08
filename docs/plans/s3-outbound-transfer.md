# S3 outbound transfer, December 2026

## Account baseline

On Dec 8, 2026, Cost Explorer returned the following daily data for Amazon Simple
Storage Service and `EUC1-DataTransfer-Out-Bytes` in account ending 1328.
Dates are UTC. GB is the unit reported by Cost Explorer.

| UTC day | Outbound usage | Unblended cost | AWS billing status |
| ------- | -------------: | -------------: | ------------------ |
| Nov 28  |       63.54 GB |          $5.72 | Finalized          |
| Nov 29  |       69.37 GB |          $6.24 | Finalized          |
| Nov 30  |        4.07 GB |          $0.37 | Finalized          |
| Dec 1   |        2.44 GB |          $0.00 | Estimated          |
| Dec 2   |       12.74 GB |          $0.00 | Estimated          |
| Dec 3   |       10.55 GB |          $0.00 | Estimated          |
| Dec 4   |       63.75 GB |          $0.00 | Estimated          |
| Dec 5   |       39.15 GB |          $2.58 | Estimated          |
| Dec 6   |      141.01 GB |         $12.69 | Estimated          |
| Dec 7   |       14.08 GB |          $1.27 | Estimated          |

The Dec 6 charge had risen from the supplied $12.23 to $12.69 when checked on
Dec 8. Grouping by billing operation attributed 140.9992 GB and $12.6899 to
`GetObject` on Dec 6, up from 39.1472 GB and $2.5819 on Dec 5. All remaining
usage was attributed to `PutObject`, at less than 0.007 GB on each day. The
variation before the spike and the missing historical workload counts make
either day alone an insufficient baseline for a 95% account savings claim.
[How AWS refreshes estimates](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/differences-billing-data-cost-explorer-data.html)

The Factory runner's cumulative telemetry showed 338,381,958,531 completed GET
body bytes when first checked on Dec 8. It lacks per-object identifiers and
retains only 120 recent S3 events. There were no S3 access logs or request
metrics configured on the Factory artifact bucket. The available CloudTrail
trail covered management events, Cost Explorer per-resource data was disabled,
and no cost-allocation tags or legacy Cost and Usage Report definitions were
returned. The Dec 6 billing increase is attributable to GETs at the account
level. Its historical split by bucket, workload, destination and unchanged
object is unknown.

## Factory workload baseline and verification

A temporary SDK probe on Dec 8 replayed the normal Factory display snapshot
against the existing Postgres stores and Frankfurt bucket
`timey-issue-artifacts2`. The destination was the local Factory host. The replay
read the production data without starting work or changing it. The initial two
snapshots returned the same 234 issues and each fetched 16 whole objects under
`factory/coordination-artifacts/`. The second snapshot's 30,090,735 bytes were
unchanged rereads, or 50% of the two-snapshot total. The probe grouped successful
logical reads by bucket, full object key, S3 version or ETag, and byte range.
It counted SDK attempts separately. The initial sample observed no SDK
retries, changed versions, or different ranges.

A second replay alternated original and updated code under the same queue
load, with one cold and five warm snapshots per side. All 12 snapshots returned
234 issues and identical content checksums after excluding the capture time.
Matching sampled keys to Postgres record references ranked the original warm
traffic as follows.

| Requesting operation                              | Objects | Warm GETs | Original body bytes | Updated body bytes |
| ------------------------------------------------- | ------: | --------: | ------------------: | -----------------: |
| Project issue flows and memberships, flow records |      13 |        65 |         115,835,660 |                  0 |
| Load issue reports for the display snapshot       |       3 |        15 |          34,618,015 |                  0 |

All 80 updated warm GETs returned HTTP 304. Every original warm GET matched a
cold read of the same object and ETag. Two original logical GETs needed an
additional SDK attempt. Each final body counted once and any bytes from the
failed attempts remain unknown. Both sides completed every snapshot without a
logical GET failure. This comparison covers payload bytes consumed by the SDK.
HTTP headers, incomplete response bodies, retry traffic and other workloads are
outside the measured byte totals.

| Matched replay      | Original body bytes | Updated body bytes | Body byte reduction | Estimated transfer cost   |
| ------------------- | ------------------: | -----------------: | ------------------: | ------------------------- |
| Cold snapshot       |          30,090,735 |         30,090,735 |                  0% | About $0.003 on each side |
| Five warm snapshots |         150,453,675 |                  0 |                100% | About $0.013 to $0        |
| All six snapshots   |         180,544,410 |         30,090,735 |               83.3% | About $0.015 to $0.003    |

Cost estimates apply approximately $0.09 per billable GB, the rate implied by
the Dec 6 usage and cost. The model divides object body bytes by 2³⁰ to estimate
GB at that rate, pending a complete billing period. GET request charges and
account-wide usage, free allowances, and rates can affect the invoice independently.

The median warm snapshot time was **4.34 s before** (2.85–4.78 s) and
**1.19 s after** (0.83–1.41 s). The paired cold runs took 4.67 s and 4.47 s.
The snapshots still read the Postgres metadata and make the same number of
logical S3 requests. The improvement coincides with skipping the 30 MB of S3
bodies per warm snapshot. The experiment did not profile the time remaining
in Postgres, network round trips or snapshot assembly.

## Account savings verification

The candidate uses conditional GETs for packed coordination artifacts. The
per-store memory limit covers the observed 30 MB working set. S3 still checks
access and the current ETag on each GET. Factory checks body size and digest
before returning it, and continues to surface missing or corrupt artifacts.
The cache starts cold after a runner restart.

After rollout, record the runner revisions and the rollout time. Compare
complete pre- and post-rollout UTC days with similar queue size, refresh count
and active workload mix. Record cold starts and any unrelated bulk transfers.
Save daily Cost Explorer unblended charges, usage quantities and estimation
flags, along with Factory body bytes, calls, SDK attempts and response times.
Recheck after the billing period is complete. Calculate the account reduction
as one minus post-rollout charges divided by comparable pre-rollout charges.
The replay proves a reduction for the measured workload. There is no
post-rollout account measurement yet.
