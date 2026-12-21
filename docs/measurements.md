# Model-managed context in long-running coding sessions

A compiler error may stop mattering after one edit. A three-line observation from hundreds of steps ago may still matter. [Freehand](https://microsoft.github.io/FreeHand/) asks what happens when the model gets to make that distinction itself.

OCM gives the model a shell, a usage meter and editable memory. It checks which steps can safely be hidden together, but sets no pruning threshold or target size. OpenCode's automatic compaction remains available.

These observations come from **one installation** of the local implementation that preceded the standalone plugin. They describe what GPT-6.3 Astra did with those controls, not a head-to-head benchmark of the release against stock OpenCode.

## How did context size change over 2,500 steps?

Four sessions contributed at least 2,500 successful Astra steps each. The chart aligns their first 2,500 steps by position, not wall time. Every point covers 100 steps from each session. The bars count edits inferred from archive activity.

![Median and P95 input tokens above the number of archive events in each 100-step interval](assets/context-horizon.svg)

Pooling the same 10,000 requests into wider intervals:

| Astra steps per session | Median input | P95 input | Edits |
| --- | ---: | ---: | ---: |
| 1–500 | 95,012 | 342,800 | 42 |
| 501–1,000 | 71,034 | 112,007 | 85 |
| 1,001–1,500 | 76,810 | 120,834 | 89 |
| 1,501–2,000 | 81,130 | 238,325 | 82 |
| 2,001–2,500 | 84,364 | 213,712 | 69 |

The context still grew between edits. By steps 2,001–2,500, however, both median and P95 input were lower than in the first 500 steps. The same four sessions contribute throughout, so the change cannot come from shorter sessions dropping out of the chart.

Across their full Astra runs, **the median interval between edits varied from 15 to 49 steps** by session. Median reductions ranged from 34% to 72%. OCM prescribed neither the timing nor the size of those edits.

## Why shell-first?

The shell lets the model filter a build log or select a few lines of a file before they enter the prompt. Memory edits handle the opposite end of the process: what to keep after the model has used the result. In the four extended sessions, the model used the shell for **14,935 of 15,409 tool calls**. The toolset was deliberately restricted. This measures how the model worked with that setup, not its preference given every tool.

## What changed on the next request?

We identified edits from archive publication times, **without looking at token changes**. In the broader sample, 13 of 16 sessions produced 501 matched events. For each event, we compared the request that led to the shell call with the first request using the edited context.

![Middle 50% of input sizes before and after an inferred edit. Medians: 98,722 and 57,675 tokens.](assets/context-reduction.svg)

| Consecutive requests | Pairs | Median input change | Drops over 10,000 tokens |
| --- | ---: | ---: | ---: |
| With a matched archive event | 501 | −42,732 | 497 |
| Other eligible continuations | 17,738 | +1,331 | 1 |

The median of the **paired percentage reductions** was **48.7%**. Each pair has its own starting size. Neither the absolute nor the percentage reduction is calculated by subtracting the two medians in the chart.

The other continuations show how input usually changed in these same sessions. They aren't a control group: the model chose when to edit and what to remove. Restricting the sample to ten Astra-only sessions leaves 143 events in seven of them, with a median reduction of 54.6%.

## What did the edits cost in cache reuse?

Changing earlier messages can invalidate the cached prompt prefix. To follow recovery without changing the sample at each step, we used 138 events from six sessions with 20 consecutive requests on each side and no other matched edit inside the window.

![Median cache share fell from 99.5% to 21.5% on the first edited request, then rose to 93.0% on the next one](assets/cache-recovery.svg)

| Input across the matched windows | 20 requests before | 20 requests after | Change |
| --- | ---: | ---: | ---: |
| All input tokens | 280.70M | 179.94M | −35.9% |
| Input not read from cache | 4.88M | 10.74M | +120.2% |

The first request with the edited context counts as step 0 of the second window. Windows can overlap. **Less context does not guarantee a lower bill.** Pricing, cache reuse, output and the work done on either side all matter. We didn't measure monetary savings.

## Workload and counting rules

The extended sample is a subset of the full sample. These totals use all eligible steps, not just the first 2,500. A step is one successful model request, including tool continuations, not a user turn or a solved task.

| Metric | ≥100 Astra steps | ≥1,000 Astra steps |
| --- | ---: | ---: |
| Root sessions | 16 | 4 |
| Successful Astra steps | 18,655 | 15,506 |
| Tool calls | 18,522 | 15,409 |
| Shell calls | 17,259 | 14,935 |
| Matched edits | 501 | 480 |
| Archived blocks in those events | 17,372 | 15,447 |
| Median input | 92,730 | 89,253 |
| P95 input | 273,096 | 255,483 |
| Cached share of input | 97.18% | 96.84% |
| Completed / failed native compactions | 0 / 1 | 0 / 1 |

- **Selection.** Idle root sessions with OCM state, excluding forks, staged reverts and the active session. Six sessions included other models, three in the extended sample. Only successful Astra steps with recorded input and cache reads count. Compactions are counted between the first and last eligible steps in each session. Subagent sessions are excluded.
- **Usage.** Input is provider-reported input plus cache reads and writes. The table divides total cache reads by total input. The recovery chart instead takes the median of individual request ratios at each offset. Percentiles use linear interpolation.
- **Matching.** Request A must end in tool calls including a completed shell call. The next request B must use the same provider, model and effort. A user turn, idle boundary, switch, error or compaction between them breaks the pair. OCM publishes new blocks after B confirms the draft. We count one event if one or more block files have modification times in the first five seconds after B completed, before the next assistant request or compaction starts.
- **Limits.** File times are a proxy, not an edit log. Restores, notes-only edits, re-exclusions of archived blocks and delayed or missing writes can be missed. Copying or backfilling archives can change the match. Four sessions account for 480 of 501 events; the events are not independent trials.

There was no stock OpenCode run of the same Astra tasks. These observations cannot isolate the effect of shell-first tools from memory management, establish task quality or show that another model would behave the same way.

The analysis runs locally. Only aggregate values are published. OCM does not send usage telemetry.

[Aggregate data](../benchmarks/observations.json) · [Offline analysis and chart generation](../benchmarks/README.md) · [Memory format and recovery](memory.md)
