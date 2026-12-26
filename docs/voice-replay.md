# Desktop voice replay

Run from the repository root with Node 24 and the core dependencies installed. Leave
`JARVIS_REAL_TIME` unset. The runner needs no keys, models, network, speakers or microphone.

```sh
npm --prefix core run --silent voice-replay -- --seed 42 --count 420
npm --prefix core run --silent voice-replay -- --policy live --seed 99 --count 210
npm --prefix core run --silent voice-replay -- --policy live --seed 42 --case 89
```

The first command compares all six policies. The second checks a different seed. The last
prints a single conversation with its PCM-derived transcripts, event times, simulated actions
and errors. Cases are numbered from zero. Use `failingCases` to reproduce a failure directly.
The JSON includes counts, nearest-rank p50, p95 and maximum times. `pairedMs` compares only
cases that pass under **every** selected policy. A missed interruption cannot improve a
policy's latency by removing a difficult case from just its own results.

## What the benchmark measures

Each of the 14 scenarios runs 30 times with seed 42. The fixtures include clean and noisy
requests, silence, background bursts, a hesitation, two correction lengths, an interruption,
a short “stop”, speech over loud playback, echo alone, “uh huh”, a slow network with jitter
and a lost connection. The runner generates 16 kHz mono PCM in 20 ms frames. Each word
position has a distinct modulated tone. A frequency detector can recover only the words
present in the samples that actually reached recognition. This catches clipped starts and
early endpoints even when the application eventually sends a reply.

The runner uses the production echo canceller, capture state machine, recognition queue,
endpoint logic, streaming speech pipeline and fallback handling. It mixes delayed output
back into the mic. Virtual time controls recognizer loading and decoding, model tokens,
synthesis, individual network packets, device delay, playback and acknowledgments.
A stub detector replaces Silero. A tone decoder replaces Parakeet. The chat, actions,
speech providers and device are all simulated. Each case checks the exact final transcript,
action count and payload, interruptions, flushes, stale audio, reply completion and idle
state. Disconnect cases also require a successful reply after the failure hold expires.

These times describe the simulated pipeline. They do not establish word error rates,
hardware latency, physical speaker cut-off, CPU usage or cloud performance. The fixture
starts with an open listening window or an existing reply. Wake recognition and push-to-talk
are covered separately by the voice tests.

## First audible answer

Use these options to reproduce the comparison. Keep the policy and the workload separate.
The command without a policy runs all six timing policies. The `stable` policy uses the
previous timing constants on the current code. It includes the new quick matcher.

```sh
npm --prefix core run --silent voice-replay -- --policy stable --seed 42 --count 420 --local --devices --lists --prefetch --status
npm --prefix core run --silent voice-replay -- --policy live --seed 42 --count 420 --local --devices --lists --prefetch --status
npm --prefix core run --silent voice-replay -- --policy live --seed 99 --count 210 --local --devices --lists --prefetch --status
npm --prefix core run --silent voice-replay -- --policy live --seed 42 --count 420 --local --devices --lists --prefetch --status --warm-voice
```

The target was 500 ms from the last user sample to the first audible **answer**.
Each row measures the same 14 scenarios, with 270 answers for seed 42 and 135 for
seed 99. Silent cases and stops must pass, but do not count as zero-time replies.
The listening tone, an interrupted answer, the progress message and a reconnect probe
cannot stop the clock. The primary comparison starts each case with an empty speech cache.

| Timing and simulated configuration | Passed | Model calls | Median ms | p95 ms |
| --- | ---: | ---: | ---: | ---: |
| Earlier branch `8c9d8a4`, every answer through the model | 420/420 | 270 | 790 | 1,230 |
| `live`, every answer through the model | 420/420 | 270 | 782 | 1,166 |
| `live --local`, clock and Kitchen only | 420/420 | 210 | 732 | 1,166 |
| `stable`, configured devices and list | 420/420 | 150 | 694 | 1,230 |
| `live`, configured devices and list | 420/420 | 150 | 540 | 1,166 |
| `live`, same options, seed 99 | 210/210 | 75 | 559 | 1,245 |
| `live`, repeated opening calibration with `--warm-voice` | 420/420 | 150 | 489 | 854 |

With `--local`, the simulated PC has a clock and Kitchen lights. `--devices` adds
one light called Desk lamp. `--lists` supplies a single Shopping list. `--prefetch`
enables a fresh offline synthesis cache for a potential light confirmation. Its
entire render time is charged, including packet delays. The tool must still report
success before the corresponding audio can play. The selected run had 60 cache
hits on prepared light confirmations. Replays with late corrections, including
400 ms pauses, discarded the original response without sending the first command.
The list tool uses the matched ID so a deletion cannot recreate the list.

Across the configured seed 42 run, 120 local replies took 476 / 739 ms (p50 / p95).
The 150 model replies took 747 / 1,276 ms. Interruptions took 235 / 370 ms to flush
the previous reply, including verification. The clock question took 288 ms at the
median. The network jitter scenario took 1,124 ms. The simulator uses fixed streamed
text. It exercises the voice pipeline directly and omits production prompt building,
cloud claim checks and actual model reasoning.

The optional `--warm-voice` control retains the opening audio of a successful model
answer across cases within a policy. It matches exact text, voice and speed. The mock
model always begins with “All done.”, giving 149 hits after one miss. This optimistic
control reached 489 ms. The fresh-cache median remained 40 ms above target.

### Timing, safety and cost

- Capture starts a complete local transcription after 32 ms of detected silence.
  The recognizer no longer queues new partial work during a quiet release. A distinctive
  first word can warm one route without sending the transcript or requesting generation.
  The model receives the finalized wording. Ordinary unclassified speech has 256 ms of
  nominal silence, questions 160 ms and a complete date change after a verified interruption
  96 ms. The full decode must finish. Onset evidence, a slower speaker and unfinished
  phrases can all extend the wait. Always-on retains its 400 ms rule.
- Sensitive actions keep at least 465 ms. A matched local light readback has a 432 ms
  minimum. Using 465 ms for those lights also passed 420/420, and raised the local median
  from 476 to 509 ms. A late or failed local lookup never blocks dispatch.
- With `--status`, spoken progress can start two seconds after thinking begins.
  The normal run had no waits that long. Tests force 2,250 and 3,500 ms provider delays,
  verify interruption or completion of the cue and compare actual answer times with
  the cue disabled. The cue uses only an offline voice and stays out of the conversation.
- The configured seed 42 run submitted exactly 7,440 user characters across all routes.
  Only 4,980 went to a model. The mock exchanges totalled 1,590 estimated input and
  1,950 estimated output tokens. No case exceeded its one-call text budget. These
  estimates use the repository estimator on user and reply text only. They exclude
  system prompts, tools, history and provider-specific tokenization. No new model
  requests or prompt instructions are needed for these optimizations.
- `core/test/voice-openings.test.ts` compares the old and new phrasing rules on
  224 streamed replies per strategy. Mean first speaker write fell from 357.73 to
  305.23 ms. Mean synthesis requests rose from 1.14 to 1.33 as phrases became
  shorter. Normalized characters per reply went from 64.89 to 64.71. Speech provider
  request limits can therefore matter even when model token use stays the same.

## Adaptive voice results at `8c9d8a4`

This section records the earlier branch. Its `live` policy is now called `stable`.

These runs simulate the same provider delays for all requests, including local clock
questions. This keeps the baseline comparable. Each pair of times shows p50 / p95 in
milliseconds. Seed 42 includes 270 replies and 90 interruptions. Seed 99 includes 135
replies and 45 interruptions. Every row uses the same synthetic detector and transcript
fixtures. The 64 ms failures all occurred on background bursts, which have no expected
reply or interruption to time.

| Run | Passed | Local decodes | Speech to volume dip | Speech to flush | End of speech to audio |
| --- | ---: | ---: | ---: | ---: | ---: |
| Earlier branch, `5f9fe3b` | 420/420 | 1,268 | — | 424 / 734 | 800 / 1,331 |
| Earlier timing constants on current code, `previous` | 420/420 | 1,271 | — | 404 / 540 | 802 / 1,331 |
| Fast onset, `short` | 390/420 | 1,379 | 60 / 60 | 238 / 354 | 790 / 1,230 |
| Selected, `live` | 420/420 | 1,316 | 60 / 60 | 236 / 382 | 790 / 1,230 |
| Selected, seed 99 | 210/210 | 647 | 60 / 60 | 249 / 374 | 802 / 1,300 |

**What changed.** The selected policy keeps 96 ms of speech before an onset. Dropping
it to 64 ms caused 30 extra simulated requests. Silence now takes 128 ms. A local full
decode runs alongside a check for more speech. Speaking speed, pauses, question shape
and room noise adjust the delay. Potential actions keep at least 465 ms of nominal
silence plus guard time before acceptance. Partial recognition targets 396 ms between
passes, bounded to 330–1,450 ms according to pace and recent decode cost. Always-on
listening retains the longer silence setting and skips speculative partials. Each
replay starts fresh. Separate repeated-observation tests exercise timing adaptation.

**Interruption.** A rise in near-end energy reduces device gain to 16% over 12 ms.
A transcript must verify the interruption before cancellation. Speech-to-duck times
end at the gain command. They exclude the ramp and real device buffering. The gain
recovers over 65 ms when speech subsides or the check rejects a different speaker.
Core limits a dip to 650 ms, and the native callback independently releases it after
one second if control messages stop. The echo reference follows changes to audio
already in the queue. A raw microphone correlation check rejects speaker-dominated
onsets while the echo filter converges. Case 89 exercises that failure mode.

All 90 seed 42 interruptions and 43 of 45 seed 99 interruptions had an early volume
dip. The other two stopped directly after verification. Neither seed dipped in the
echo-only cases. Seed 99 had one extra brief dip during a reply after the user finished
speaking (case 21). `extraDucks` counts gain commands outside the speech window with
100 ms of trailing tolerance. A dip alone never counts as an interruption.

**Cost and timing.** Seed 42 produced 705 partials and 270 simulated model requests
with exactly 7,440 user characters, the same request count and payload length as the
earlier branch. A partial can issue one category hint to prewarm a route. It cannot
send words, start model generation, speak or run a tool. Short date changes to simple
calendar or weather questions can replace a fragment with the revised question. This
may add a few words to that turn. There is no new recurring prompt. The benchmark
measures calls and input characters. Billed tokens were not measured.

**Local shortcuts.** Run
`npm --prefix core run --silent voice-replay -- --policy live --seed 42 --count 420 --local`
to enable the production quick matcher with a fixed clock and a simulated kitchen light.
The same 420 cases passed. The 30 time questions and 30 light commands used no model,
leaving 210 simulated model requests. On those 60 inputs, time to first audio fell
from 662 / 937 ms to 402 / 728 ms. The mock bulb takes 12 ms to acknowledge a change.
The median across all 270 replies fell from 790 to 760 ms. The light shortcut predates
this change. The clock shortcut is new. Separate chat tests cover calculation and unit
conversion using the actual calculator and check that chat titles skip inference.

The median reply remains above 500 ms and the 95th percentile above 1 s. Median time
to a final transcript alone was 477 ms. Late corrections and variable provider
delays account for much of the remaining wait. The sweep retained the correction
guard because a premature action is expensive to undo.

**Streaming playback.** In `voice-continuation.test.ts`, two simulated 40 ms packets
arrived 105 ms apart. After learning the gap, the player waited 73 ms before starting,
reducing the underrun from 65 ms to zero. Startup returned to zero with healthy
packets. The reserve is capped at 90 ms, cancels immediately and expires after a minute
of inactivity. On the simulated phone path, adapting WAV batches from 160 to 100 ms
reduced the longest gap between deliveries from 440 to 220 ms. Voice cues and phrase
pauses are processed locally. “Carry on” reuses generated text, so another synthesis
request can still be needed. The resumption point is approximate without word timings.

## Acoustic benchmark

Run `npm --prefix core run --silent voice-acoustic` with FFmpeg built with the
`flite` filter. Add `-- --details` to inspect individual observations. The runner
synthesizes eight phrases with four local voices (awb, kal16, rms and slt), using
a separate phrase for enrollment. Conditions include room reflections, short
utterances, competing speech, noise, pitch and speed changes, limited TV bandwidth,
distortion and double-talk. No recording, model service or sound device is needed.

| Other voices rejected | Fixed thresholds | Duration-aware thresholds |
| --- | ---: | ---: |
| All phrases | 402 / 800 | 577 / 800 |
| Three held-out phrases | 151 / 300 | 212 / 300 |

The selected filter rejected none of 288 enrolled-speaker samples. It treated 120 as
uncertain. Of the other voices, 220 uncertain samples and three false matches passed.
This is an experimental room filter. The same four synthetic speakers appear in
both splits, and the results cannot establish accuracy on real people. The filter
is off by default, grants no privileges and always allows push-to-talk.

Across 32 mixes with both voices present, the production echo canceller improved
near-end SNR in every case. Median SNR rose from 2.7 to 15.85 dB. Median echo
attenuation was 16.4 dB (range 6.4–48.8). Repeating the benchmark on this build
produced byte-identical detailed JSON. Different FFmpeg or Flite builds may vary.

## Current stage measurements

The following measurements include the configured `live` run with seed 42 and an empty cache at the start of each case. An interval
is omitted when the stage did not occur. For example, overlap can start while VAD is
already active, and a short stop needs no model reply. Intervals can overlap, so adding
the percentiles would double-count time. Zero means the events shared a virtual clock tick.
`verification` includes retries from the first check on the accepted speech segment.
It can start before the user speaks if echo has already triggered the detector. The
`speechToFlush` measurement always starts at the first user sample. `recoveredFirstAudio`
starts with the next request after the 30-second fallback hold.

| Interval | Samples | p50 ms | p95 ms | Max ms |
| --- | ---: | ---: | ---: | ---: |
| `load` | 392 | 0 | 712 | 1243 |
| `vadStart` | 299 | 100 | 260 | 280 |
| `firstPartial` | 259 | 245 | 832 | 1046 |
| `partialDecode` | 259 | 85 | 109 | 114 |
| `vadEnd` | 300 | 40 | 80 | 240 |
| `endpoint` | 300 | 40 | 80 | 240 |
| `recognizerQueue` | 300 | 0 | 52 | 303 |
| `finalDecode` | 300 | 94 | 119 | 131 |
| `endpointHold` | 300 | 228 | 348 | 372 |
| `endToFinal` | 300 | 440 | 473 | 497 |
| `dispatch` | 270 | 3 | 3 | 3 |
| `localAnswer` | 120 | 12 | 12 | 12 |
| `chunk` | 270 | 30 | 194 | 294 |
| `synthQueue` | 270 | 0 | 0 | 0 |
| `synthFirstPiece` | 270 | 84 | 333 | 459 |
| `trim` | 270 | 0 | 0 | 0 |
| `outputQueue` | 270 | 0 | 0 | 0 |
| `device` | 270 | 22 | 37 | 38 |
| `playback` | 270 | 1425 | 1859 | 2384 |
| `endToAudible` | 270 | 540 | 1166 | 1483 |
| `endToAnswerAudio` | 270 | 540 | 1166 | 1483 |
| `finalToAnswerAudio` | 270 | 258 | 991 | 1315 |
| `deltaToAnswerAudio` | 270 | 144 | 548 | 689 |
| `endToLocalAudio` | 120 | 476 | 739 | 752 |
| `localRender` | 60 | 209 | 264 | 273 |
| `recall` | 150 | 7 | 7 | 7 |
| `modelFirstDelta` | 150 | 176 | 543 | 709 |
| `modelFull` | 150 | 313 | 1150 | 1393 |
| `endToModelAudio` | 150 | 747 | 1276 | 1483 |
| `speechToDuck` | 89 | 60 | 60 | 220 |
| `verification` | 90 | 88 | 109 | 292 |
| `verifiedToFlush` | 90 | 0 | 0 | 0 |
| `speechToFlush` | 90 | 235 | 370 | 390 |
| `flushToCancel` | 90 | 0 | 0 | 0 |
| `flushToStreamEnd` | 90 | 0 | 0 | 0 |
| `dropToFallback` | 30 | 120 | 162 | 169 |
| `recoveredFirstAudio` | 30 | 120 | 162 | 169 |
| `recoveredPlayback` | 30 | 645 | 645 | 645 |

## First implementation at `5f9fe3b`

The historical results below use the runner and code at `5f9fe3b`. Use that revision for
the original three-policy comparison.

The historical run used the unmodified core at GitHub commit `26f51e8` with the same
fixture driver, detector timings of 250/400 ms and mock providers. To reproduce it, extract
that commit into a separate checkout and use the same core dependencies. Copy
`core/scripts/voice-{fixtures,replay}.ts` and `core/src/voice/realtime.ts` into that checkout
for the driver imports, then run `node --experimental-transform-types --no-warnings
scripts/voice-replay.ts --policy fixed --seed 42 --count 420` from its core directory.
The older service ignores the new timing hooks. The driver measures end-to-end times from
microphone samples and playback events in both versions.

**Historical comparison.** The old service passed 377 of 420 cases and missed 33
interruptions. The new service passed all 420, including all 90 interruptions, and also
passed 140 of 140 with seed 99. The table uses the **same 377 successful cases** for
both versions. Each time is p50 / p95 in simulated milliseconds.

| Interval | Samples | GitHub `26f51e8` | Live |
| --- | ---: | ---: | ---: |
| End of speech to final transcript | 257 | 510 / 1,121 | 460 / 533 |
| End of speech to first audible reply | 257 | 931 / 2,515 | 802 / 1,338 |
| Start of interruption to speaker flush | 54 | 1,111 / 1,239 | 444 / 815 |

**Timing choices.** All three policies below run the new code. The fixed policy uses the
old timing constants. Counts cover 420 cases per policy. The two timing columns use the
338 cases all three handled correctly, with 203 audible replies and 68 interruptions.

| Policy | Passed | Local decodes | End to audio, ms | Speech to flush, ms |
| --- | ---: | ---: | ---: | ---: |
| Fixed | 391 | 585 | 871 / 1,521 | 1,105 / 1,272 |
| Aggressive | 360 | 1,307 | 563 / 1,246 | 367 / 748 |
| Live | 420 | 1,268 | 807 / 1,364 | 412 / 782 |

The aggressive policy committed early on all 60 corrections. The live policy allows
96 ms for onset and 160 ms for silence. It starts the final decode during a 180 ms pause
guard. Background noise adds up to 100 ms. Potential actions such as setting an alarm
get another 120 ms for a correction. Resumed speech invalidates an unfinished decode.
A sentence ending mid-thought gets up to two one-second extensions. Always-on listening
keeps its 400 ms silence rule and skips speculative partials.

A 128 ms onset missed three short stops after echo cancellation. Case 34 has two 112 ms
runs separated by a 48 ms dip. The 96 ms setting caught all three. With playback echo
already triggering the detector, retrying sooner after an inconclusive transcript reduced
p95 time to flush across the 30 overlap cases from 1,210 to 836 ms, at a cost of ten
more local decodes.

**Request cost.** Local recognition did more work, with 1,268 decodes versus 576 on
the historical run. The live run produced 592 partials and exactly 270 simulated requests
with the expected 7,440 characters. No partial started a provider request or tool.
`core/test/chat-retry.test.ts` separately compares the system prompt, history, context,
tools and user text delivered to a mock provider with and without local planning. They
match and each sends once. The benchmark does not estimate billed tokens. Splitting long
openings at a natural clause can increase the number of synthesis requests. Google usage
accounting and prefetch limits still apply.

**Speech output.** In the separate five-opening test in `core/test/voice-streaming.test.ts`,
feeding four characters every 24 ms reduced mean time to the first speakable chunk from
821 to 442 ms with the new clause rule. The trimmer released voiced audio after the first
20 ms packet, down from 420 ms. Both tests measure client buffering. The Google REST service
may still buffer a complete result before sending any audio, and the Windows fallback
renders a complete chunk at a time.

## Diagnostics and recovery

Settings → Voice → Advanced voice settings → Voice diagnostics shows per-stage
medians and p95 for the last 100 captures plus resettable session counts. Open
the panel for the three-second refresh. No transcript or recording is stored by
the statistics collector. Recognition and speaker profile controls are local to the PC.

The desktop service reports `voice: latency` at debug level. Group events by capture
`id` within a process. `atMs` is monotonic and `elapsedMs` starts at capture or overlap
detection. The records contain only timing, stage and ID. Use the last endpoint,
decode start and decode completion after a correction. In a live run `output` means
first PCM sent to the desktop and `played` is its end acknowledgment. Only the simulated
device provides exact first-audible timing. The `verified` to `flushed` interval covers the
synchronous cancellation path. Waiting for enough speech to verify the interruption
accounts for most of the delay.

On microphone loss the service clears the capture, pre-roll, detector history and pending
recognition. The next mic starts clean. Playback connections receive audio only after a
matching stream start. Disconnecting during playback discards that stream's tail.
A missing heartbeat or blocked native write forces reconnection with backoff. A failed
voice can fall back locally, and a partially heard sentence is never replayed from the
beginning. The phone can retry the existing chat request ID without repeating the action.
The socket and chat tests cover stale packets, half-open connections, cancellation during
playback and idempotent retries.
