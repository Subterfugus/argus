# Jarvis research

> **Name.** The app was called Jarvis when this research was done; it has been Argus since 1.20. The wake-word figures below were measured on “Hey Jarvis”, not on “Hey Argus”.

Verified against sources available on 2026-11-18. Download sizes are decimal unless marked GiB. Performance figures identify local measurements, external tests, or estimates.

## Decisions

- Local LLM — `gemma4:12b-it-q4_K_M`, 8K context, thinking off for voice.
- Router — `qwen3.5:2b-q4_K_M`, constrained intent schema and optional simple replies.
- Semantic memory — `embeddinggemma-2:270m-q8_0-text`, 768-dimensional vectors.
- Wake word — Sherpa Zipformer GigaSpeech INT8, “Hey Jarvis”, with Silero VAD for command endpointing.
- STT — Parakeet TDT 0.6B v2 INT8 on CPU.
- TTS — Kokoro multi-lang v1.0, British `bm_george` (SID 26), via Sherpa.
- Claude — Agent SDK streaming input and in-process Jarvis MCP tools, with the locally installed Claude Code for personal use.
- Codex — Persistent `codex app-server` over stdio for voice deltas, `@openai/codex-sdk` for simpler turns, Jarvis tools over MCP.
- Windows bundle — Tauri NSIS with stock Node 24.22.3 x64, JS bundle and native dependencies as on-disk resources.

## 1. Local LLM

**Default: `gemma4:12b-it-q4_K_M` at 8,192 context, thinking off.** It led the contemporaneous Local Agent Bench 16 GB-fit tool suite and leaves GPU headroom for the router. Its measured 37.7 tok/s on a 5060 Ti is close to the goal. The 4070 Ti SUPER's higher bandwidth makes >40 plausible, pending a warm Ollama run. [Tool benchmark](https://localagentbench.com/results/) · [Ollama 8K speed measurements](https://github.com/bschwabQ/ollama-load-test/blob/main/ollama-tuning.md#benchmark-results-gemma412b-it-q4_k_m-rtx-5060-ti-16gb)

| Rank | Exact pull and download | Est. GPU allocation at 8K → 16K, q8 KV, one sequence | Reported generation speed | Tool behavior |
| --- | --- | --- | --- | --- |
| 1 | `ollama pull gemma4:12b-it-q4_K_M`, Q4_K_M, 8.0 GB, [registry](https://ollama.com/library/gemma4:12b-it-q4_K_M) | ~8–9 → 9–10 GiB | 37.7 tok/s, 639 ms TTFT, Ollama, RTX 5060 Ti 16 GB, 8K, think off | 100% single tool, 97% multi-step, 95% schema in the linked suite |
| 2 | `ollama pull gpt-oss:20b`, MXFP4 MoE, 14 GB, [registry](https://ollama.com/library/gpt-oss:20b) | ~12–13 → 12–14 GiB. Lab reports 12 GB at 32K on 3090. Check desktop VRAM and GPU split. | ~170 tok/s reported in llama.cpp CUDA on a 4070 Ti SUPER, Windows. Ollama and long filled prompts can differ. [Tester’s results](https://www.reddit.com/r/LocalLLM/comments/1xas4tv/8_gb_16_gb_gpu_for_local_coding_models_what_changed/) | 100% single tool, 94% multi-step, 97% schema. Mandatory low-level reasoning can delay first spoken text. |
| 3 | `ollama pull qwen3.5:9b-q4_K_M`, Q4_K_M, 6.6 GB, [registry](https://ollama.com/library/qwen3.5:9b-q4_K_M) | ~6–7 → 6–8 GiB. Lab reports 6.7 GB at 32K on 3090. | ~63 tok/s in llama.cpp CUDA on RTX 5060 Ti 16 GB with Q4_K_XL, speculation off, short/code/agent workload. [Measured recipe](https://github.com/5p00kyy/club-5060ti/blob/main/docs/single-5060ti.md#qwen35-9b-single-card-recipe) | 100% single tool, 85% multi-step, 97% schema. Faster fallback with lower multi-step pass rate. |

- The tool percentages come from one test suite, with runs on RTX 3090 and its own prompting/settings. Run Jarvis schemas with thinking off before relying on those rates. Record warm time to first visible text, time to first valid tool call, and tool-chain success separately from decode rate. Recent `nemotron-3.5-bolt:e4b` is voice-focused and worth a later A/B, but scored 85% multi-step in that suite. Official Qwen3.8 27B and Ornith-1.5 35B tags exceed practical VRAM at normal 4-bit settings. [Bolt results](https://localagentbench.com/models/nemotron-3-5-bolt-e4b/) · [NVIDIA report](https://arxiv.org/abs/2611.20771) · [Qwen3.8 tags](https://ollama.com/library/qwen3.8/tags) · [Ornith tags](https://ollama.com/library/ornith-1.5/tags)
- Registry layer totals in bytes for a fresh pull: Gemma `8,021,618,699`, gpt-oss `13,793,441,427`, Qwen 9B `6,550,825,373`, router `1,945,781,181`, embeddings `303,957,280`. These cover download layers, while VRAM depends on runner buffers, active encoders and cache.
- **Router:** `ollama pull qwen3.5:2b-q4_K_M`, 1.9 GB, Q4_K_M. Use `think:false`, `num_ctx:2048`, a short enum/JSON schema and a small output budget. Route low-confidence or consequential operations to the main model. Skip the routing model for explicit hotkeys and already-classified requests. [Router tag](https://ollama.com/library/qwen3.5:2b-q4_K_M)
- **Semantic memory:** `ollama pull embeddinggemma-2:270m-q8_0-text`, 304 MB, native 768 dimensions. Batch `POST /api/embed` with `title: none | text: <memory>` for each stored item and `task: search result | query: <query>` for retrieval. Version the model, dimension, and prefix scheme with the index. [Embedding tag](https://ollama.com/library/embeddinggemma-2:270m-q8_0-text) · [Google task prefixes](https://ai.google.dev/gemma/docs/embeddinggemma/model_card_2) · [Embed API](https://docs.ollama.com/api/embed)
- **Windows:** Local WinGet and upstream both reported **0.40.16**. Install via `winget install --id Ollama.Ollama --exact --source winget`. [Direct x64 installer, 1,857,663,944 B](https://github.com/ollama/ollama/releases/download/v0.40.16/OllamaSetup.exe) · [Release](https://github.com/ollama/ollama/releases/tag/v0.40.16)
- **Runtime:** Set user env `OLLAMA_KEEP_ALIVE=30m`, `OLLAMA_NUM_PARALLEL=1`, and initially `OLLAMA_MAX_LOADED_MODELS=3` if co-residency fits. Flash Attention defaults to auto on compatible setups. Set `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0` to try lower cache memory, then compare if a runner rejects it or speed regresses. Fully exit and relaunch the Windows tray app after changes. Keep Ollama on loopback, use `OLLAMA_MODELS` only if relocating to another disk. Install default/router/embed first (~10.2 GB models); pull fallback models only for A/B. Verify full offload with `ollama ps` and actual process VRAM with `nvidia-smi`. [Ollama FAQ](https://docs.ollama.com/faq)
- **Voice API:** Send `think:false` for Gemma and Qwen. For gpt-oss explicitly use `think:"low"`, the minimum supported effort. Send `think:true` for optional longer Gemma/Qwen reasoning. Keep `message.thinking` out of TTS. Stream `message.content`; aggregate `message.tool_calls`, validate arguments, append both the assistant turn and `{role:"tool",tool_name:name,content:JSON.stringify(result)}`, then request the next turn with the same tool list. Deduplicate side effects before any retry. [Thinking](https://docs.ollama.com/capabilities/thinking) · [Tools](https://docs.ollama.com/capabilities/tool-calling)

```ts
const stream = await fetch("http://127.0.0.1:11434/api/chat", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "gemma4:12b-it-q4_K_M", messages, tools, stream: true,
    think: false, keep_alive: "30m", options: { num_ctx: 8192 },
  }),
});
// Read NDJSON by complete lines. Final-frame decode rate = eval_count * 1e9 / eval_duration.
```


## 2. Voice stack on Windows (Node.js)

Install `sherpa-onnx-node@2.0.1` with optional deps enabled. npm resolves the Win x64 N-API prebuild `sherpa-onnx-win-x64@2.0.1`. Loaded successfully on this i7-14700F under Node **24.13.0**, win32 x64. Sherpa bundles ONNX Runtime **1.28.2**. `onnxruntime-node@1.31.1` also ran standalone, but loading Sherpa first and ORT second in the same process reproduced `ERR_DLOPEN_FAILED`. ORT-first imported both in a smoke check. If using both, isolate ORT in a separate **process**, since worker threads share the Windows DLL loader. No DLL juggling is needed for the recommended Sherpa-only path. [Sherpa v2.0.1](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.1) · [Node native examples](https://github.com/k2-fsa/sherpa-onnx/tree/v2.0.1/nodejs-addon-examples) · [ORT Node](https://onnxruntime.ai/docs/get-started/with-javascript/node.html)

### 2a. Wake word

**Use Sherpa Zipformer GigaSpeech INT8, initially only “Hey Jarvis”.** [Exact 17,626,723-byte archive](https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2). The newer [ZH/EN 32.9 MB model](https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2) is a fallback if adding Chinese. Use the three `{encoder,decoder,joiner}-epoch-12-avg-2-chunk-16-left-64.int8.onnx` files and `tokens.txt`. On this PC, KWS plus VAD consumed ~1.0–1.4 CPU seconds per 30 seconds of silence/speech fed from memory, around 0.12–0.17% of the 28-logical-CPU machine before capture overhead. It detected two synthesized “Hey Jarvis” voices and passed “Hey Travis” and bare “Jarvis” as negatives. Measure actual mic recall, background false accepts per hour and whole-process CPU separately. [KWS tuning and token syntax](https://k2-fsa.github.io/sherpa/onnx/kws/index.html) · [Node example](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.1/nodejs-addon-examples/test_keyword_spotter_transducer.js)

- Write UTF-8 `keywords.txt`. This exact BPE sequence was generated on the shipped `bpe.model`: `▁HE Y ▁JA R VI S :1.0 #0.25 @HEY_JARVIS`. Bare Jarvis is `▁JA R VI S :1.0 #0.25 @JARVIS`. Start with the longer phrase to reduce accidental triggers. Raise `#` if false accepts are high, lower it if recall is poor. SentencePiece consumes uppercase for these phrases. Open vocabulary still depends on the shipped token inventory.
- Create `new KeywordSpotter({featConfig:{sampleRate:16000,featureDim:80},modelConfig:{transducer:{encoder,decoder,joiner},tokens,numThreads:1,provider:"cpu"},keywordsFile})`. Feed `stream.acceptWaveform({sampleRate:16000,samples})` for float32 samples in [-1, 1]. While `kws.isReady(stream)`, call `decode(stream)` and check `getResult(stream).keyword`, then `reset(stream)` on detection. Keep a ~0.5 s sample ring so commands spoken immediately after wake survive decoding lag. Suppress wake while playing TTS initially, with push-to-talk as a separate path.

**openWakeWord option:** Fixed “Hey Jarvis” model has a second verifier trained on confusable negatives. Its model card publishes no held-out false-accept/false-reject rates for this checkpoint. Expect less reliable recall for bare “Jarvis”. Code Apache-2.0, pretrained models CC BY-NC-SA 4.0. Good A/B if Sherpa is too sensitive to TV. Compare misses over near/far/noisy requests and false accepts per hour of background speech, and log sustained process CPU. [Hey Jarvis model card](https://github.com/dscripka/openWakeWord/blob/main/docs/models/hey_jarvis.md) · [License and generic runtime notes](https://github.com/dscripka/openWakeWord#license)

| ONNX asset | TS tensor contract, executed locally |
| --- | --- |
| [melspectrogram.onnx](https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/melspectrogram.onnx), 1,087,958 B | `input` float32 `[1,1760]` → `output [1,1,8,32]`. Every 1,280 new samples (80 ms), prepend the preceding 480 raw samples. Cast PCM16 to float32 **at PCM16 scale**. Transform each output `m/10+2` and append the eight frames. |
| [embedding_model.onnx](https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/embedding_model.onnx), 1,326,578 B | `input_1 [1,76,32,1]` → `conv2d_19 [1,1,1,96]`. Use latest 76 mel frames, time-major. Every 8 new frames emit one embedding. |
| [hey_jarvis_v0.1.onnx](https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/hey_jarvis_v0.1.onnx), 1,271,370 B | `x.1 [1,16,96]` → `53 [1,1]` score. Keep last 16 embeddings oldest first. |

Create CPU ORT sessions once, with `intraOpNumThreads:1,interOpNumThreads:1`. Buffer partial packets and process every 80 ms hop in order. Initialize mel ring with ones and suppress detection during startup/warm-up. For exact startup parity, upstream seeds embeddings with four seconds of low-level random PCM and suppresses its first five prediction frames. Start with score 0.5, tune using the microphone, add cooldown and optionally recent VAD. Continuous audio gives the feature model its needed history. [Reference feature implementation](https://github.com/dscripka/openWakeWord/blob/main/openwakeword/utils.py) · [Prediction implementation](https://github.com/dscripka/openWakeWord/blob/main/openwakeword/model.py)

### 2b. VAD

Use Sherpa `Vad` and [silero_vad.onnx](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx), 643,854 B. Use 16 kHz mono normalized `Float32Array`, feed exactly 512 samples (32 ms) from a buffer, and keep 1 thread. Start with threshold 0.5, min speech 0.20–0.25 s, min silence 0.32–0.45 s, max speech ~20 s. Consume completed segments with `front()/pop()`. Keep PCM pre-roll and preserve samples between packets. Keep shorter endpointing for commands and longer endpointing for dictation. PTT can use button-up as the endpoint. [Node VAD example](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.1/nodejs-addon-examples/test_vad_microphone.js)

### 2c. STT

**Default: NVIDIA Parakeet TDT 0.6B v2 INT8, CPU.** English-only, punctuation and casing, 4 threads to start. Local Node test on this i7-14700F decoded the same 5.00 s English fixture five times at **352–360 ms** warm with 4 threads, **417–544 ms** at 2 threads. Add ~320–450 ms VAD hangover after live speech. Test noise, proper nouns, timers and minimal utterances separately. Load once at startup, accept a completed segment, use `decodeAsync`. For partial results use an actual streaming model such as Nemotron 3.5 or Moonshine v2. Keep CPU as the default inference provider. [Sherpa Parakeet v2 guide](https://github.com/k2-fsa/sherpa/blob/master/docs/source/onnx/pretrained_models/offline-transducer/nemo/parakeet-tdt-0.6b-v2.rst) · [NVIDIA v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2)

| Choice | Exact archive and compressed bytes | Expected warm latency for 5 s speech |
| --- | --- | --- |
| Parakeet v2 INT8 | [482,440,461 B](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2), ~0.66 GB unpacked | ~0.35–0.55 s locally, inference after endpoint |
| Parakeet v3 INT8 | [487,211,443 B](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2) | Budget ~0.4–0.7 s pending local A/B, 25 European languages and bigger vocabulary. [NVIDIA v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) |
| Whisper large-v3 Turbo | [563,790,207 B](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-turbo.tar.bz2) | Slower CPU fallback. Budget seconds, pending local A/B. Sherpa tar contains INT8 graphs. Set English and transcribe. An external OpenVINO CPU benchmark favored Parakeet for throughput with different runtime and hardware. [CPU comparison](https://loudness.ai/assets/research/cpu-transcription-v1/LA-RB-2026-001-en.pdf) |
| Moonshine v2 English base / tiny | [111,266,225 B base](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-moonshine-base-en-quantized-2026-02-27.tar.bz2) / [29,858,559 B tiny](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27.tar.bz2) | Budget sub-second on this CPU, pending local A/B. For low-footprint streaming, start with base. [Moonshine v2](https://k2-fsa.github.io/sherpa/onnx/moonshine/models-v2.html) |
| Nemotron 3.5 ASR streaming 560 ms INT8 | [475,271,763 B](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11.tar.bz2) | Worth A/B for partials while speaking. 560 ms is the configured audio chunk duration. [Sherpa ASR release assets](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models) |

```ts
const asr = await sherpa.OfflineRecognizer.createAsync({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: { encoder, decoder, joiner }, // encoder/decoder/joiner.int8.onnx
    tokens, modelType: "nemo_transducer", provider: "cpu", numThreads: 4,
  },
  decodingMethod: "greedy_search",
});
const segment = asr.createStream();
segment.acceptWaveform({ sampleRate: 16000, samples });
const { text } = await asr.decodeAsync(segment);
```

### 2d. TTS

> **History.** This section is the research behind the first voice (Kokoro, through Jarvis 1.6). Since 1.8 Jarvis
> speaks with Google Cloud Text-to-Speech, Chirp 3: HD voices (`core/src/voice/google.ts`), with the built-in
> Windows voice as the offline fallback (`core/src/voice/windows.ts`). Nothing below is downloaded or used now.

**Default: [Kokoro multi-lang v1.0](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2), 349,886,476 B, `bm_george` SID 26, 24 kHz mono.** Use `model.onnx`, `voices.bin`, `tokens.txt` and `lexicon-gb-en.txt`. On this CPU, 4 threads and three short replies gave **RTF 0.37–0.44** (lower is faster), first chunk **0.85–1.15 s** through Node 2.0.1. The English-only [v0.19](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2) saves ~30 MB and has 11 voices with different IDs. The newer v1.1 has a different voice roster and lacks the George/Emma/Lewis IDs. [Kokoro maps and audio](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html) · [v1.1 map](https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_1.html)

| Archive / voice group | Speaker IDs |
| --- | --- |
| v1.0 American female | 0 af_alloy, 1 af_aoede, 2 af_bella, 3 af_heart, 4 af_jessica, 5 af_kore, 6 af_nicole, 7 af_nova, 8 af_river, 9 af_sarah, 10 af_sky |
| v1.0 American male | 11 am_adam, 12 am_echo, 13 am_eric, 14 am_fenrir, 15 am_liam, 16 am_michael, 17 am_onyx, 18 am_puck, 19 am_santa |
| v1.0 British female | 20 bf_alice, **21 bf_emma**, 22 bf_isabella, 23 bf_lily |
| v1.0 British male | 24 bm_daniel, 25 bm_fable, **26 bm_george**, **27 bm_lewis** |
| v0.19 English | 0 af, 1 af_bella, 2 af_nicole, 3 af_sarah, 4 af_sky, 5 am_adam, 6 am_michael, **7 bf_emma**, 8 bf_isabella, **9 bm_george**, **10 bm_lewis** |

- **Sherpa 2.0 caveat:** `dataDir`/eSpeak is ignored. Supply `kokoro.lexicon` or externally phonemize and set `GenerationConfig.phonemeCodepoints` (`number[][]`). Normalize numerals, dates, acronyms and symbols into words. Extend the lexicon for names. The US lexicon dropped “Jarvis” in a local test, and an added `jarvis ʤ ˈ ɑ ɹ v ɪ s` entry restored it. Use the GB pronunciation in the default voice's lexicon, e.g. `jarvis ʤ ˈ ɑ ː v ɪ s`. [2.0 migration](https://github.com/k2-fsa/sherpa-onnx/issues/3731)
- **Streaming:** Set `maxNumSentences:1`. Buffer LLM visible deltas to sentence/clause boundaries and enqueue one synthesis job per chunk. `OfflineTts.createAsync(config)` once, then `generateAsync({text,generationConfig:new GenerationConfig({sid:26,speed:1}),onProgress})`. Play streamed samples as the callback produces them, or play the returned complete chunk. Choose one to avoid duplicate audio. Synthesize the next sentence concurrently with playback, cancel the queue on PTT/barge-in, and handle buffer lifetimes in the async callback. [Sherpa async Kokoro example](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.1/nodejs-addon-examples/test_tts_non_streaming_kokoro_en_lexicon_async.js)
- **Speed alternative:** [Supertonic 3 INT8 Sherpa pack](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-supertonic-3-tts-int8-2026-05-11.tar.bz2), 128,774,318 B, smaller and faster in external CPU comparisons, different voices. Keep Kokoro for the British voice target. [Measured TTS comparisons](https://github.com/gauravvij/kokoro-tts-vs-supertonic-3-tts)

### 2e. Microphone capture

Use Rust `cpal` WASAPI in Tauri plus `rubato` and a binary loopback WebSocket to Node. Current registry pins are `cpal` **0.18.2** and `rubato` **5.1.0**. For an all-Node prototype Sherpa's sample uses `node-cpal` and `LinearResampler`. The Rust path lets the tray process own device lifetime. [CPAL WASAPI support](https://docs.rs/cpal/0.18.2/cpal/) · [Rubato release](https://crates.io/crates/rubato/5.1.0) · [Rubato API](https://docs.rs/rubato/latest/rubato/) · [Node prototype](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.1/nodejs-addon-examples/test_vad_microphone.js)

- Read native input config (often 48 kHz, stereo, f32). In the real-time callback copy into a bounded preallocated queue. On a worker downmix and pass continuous blocks through `Fft` for fixed ratio or `Async::new_sinc` for adjustable ratio, then clip/quantize to little-endian PCM16. Bypass resampling for native 16 kHz. Keep resampler state and account for its output delay.
- Send 20 ms binary frames (320 samples / 640 bytes), with a versioned format handshake and gap detection. Restrict desktop IPC to `127.0.0.1` and authenticate the peer with a per-launch token. Keep Android access on a separate authenticated listener. Rebuffer to 512 for VAD and 1,280 for openWakeWord.
- Keep capture through tray/overlay hide. Reopen on device invalidation, default-device changes, suspend/resume or Bluetooth profile changes. Report denied microphone privacy access and dropped frames. Keep the capture callback free of I/O, allocation, waiting and inference. Avoid putting model work on the Node event loop.


## 3. Claude Code and Codex providers

Keep provider sessions separate from the local conversation transcript. Open one warm session per provider and active conversation. Queue one user turn at a time, use provider interrupt on cancellation, and keep Jarvis tool validation and confirmation in the core.

### Claude Code

- **Versions:** npm `@anthropic-ai/claude-agent-sdk@0.3.327` (Node ≥18.14), installed CLI **2.1.326**. Local `claude auth status --json` reported the existing Claude.ai Pro login. A no-prompt SDK initialization against the actual local executable returned its model inventory. No model turn was sent. [TypeScript API](https://code.claude.com/docs/en/agent-sdk/typescript)
- **Personal local setup:** Select the unmodified `claude.exe` using `pathToClaudeCodeExecutable`, run under the same signed-in Windows user, and let Claude Code resolve its own saved login. Omit API-key and provider-routing overrides in that child environment if testing subscription mode. Keep normal profile variables and credentials in Claude Code. `--bare` disables this OAuth lookup in the installed CLI. If login is stale, run `claude auth login` in its native flow. Anthropic documents ordinary individual use and explicitly restricts third-party products offering Claude.ai login or routing users' subscription credentials. Use Claude Console API-key or supported cloud credentials if shipping Jarvis as a third-party product. [Claude Code authentication](https://code.claude.com/docs/en/authentication) · [Agent SDK authentication terms](https://code.claude.com/docs/en/agent-sdk/overview) · [Claude Code distribution and authentication terms](https://code.claude.com/docs/en/legal-and-compliance)
- **Streaming input:** Call `query({prompt: AsyncIterable<SDKUserMessage>,options})` once. Feed a push-backed queue of complete user messages and keep it open between voice turns. A `result` event finishes one turn, while the iterator stays open. Capture `system/init.session_id` and use `resume: sessionId` after process restart if persistence is enabled. Use `q.interrupt()` for the current turn and `q.close()` to shut down. [Streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) · [Sessions](https://code.claude.com/docs/en/agent-sdk/sessions)
- **Tool surface:** `tools: []` removes built-ins, while array names select specific built-ins. `mcpServers:{jarvis}` exposes in-process tools as `mcp__jarvis__<name>`. Set `settingSources:[]` and `strictMcpConfig:true` to keep local project preferences and external MCP configs out of this mode. `allowedTools` auto-approves matching calls. `disallowedTools` denies or removes them. [Custom tools](https://code.claude.com/docs/en/agent-sdk/custom-tools) · [Permissions](https://code.claude.com/docs/en/agent-sdk/permissions)
- **Permission callback:** Explicit `permissionMode:"default"` with host prompts invokes `canUseTool(name,input,{signal,...})` for unresolved calls. Return `{behavior:"allow",updatedInput:input}` or `{behavior:"deny",message:"..."}`. A matching allow rule can skip this callback. Use a Jarvis tool-handler gate (or `PreToolUse`) for invariants on every call. `dontAsk` and `permissionPrompts:"none"` suppress callback prompts. [Permission flow](https://code.claude.com/docs/en/agent-sdk/permissions)
- **Text:** Set `includePartialMessages:true`. Speak only `stream_event.event` where `type==="content_block_delta"` and `delta.type==="text_delta"`. Completed `assistant` blocks and `result` also carry text. Use those for reconciliation and avoid duplicate speech. [Output events](https://code.claude.com/docs/en/agent-sdk/streaming-output)

```ts
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

const jarvis = createSdkMcpServer({
  name: "jarvis", version: "1.0.0",
  tools: [tool("get_timer", "Read a Jarvis timer", { id: z.string() },
    async ({ id }) => ({ content: [{ type: "text", text: await readTimer(id) }] }))],
});
const q = query({
  prompt: userMessageQueue, // AsyncIterable<SDKUserMessage>
  options: {
    cwd, pathToClaudeCodeExecutable: localClaudeExe,
    model: "claude-haiku-5-5", effort: "low",
    tools: [], settingSources: [], strictMcpConfig: true,
    mcpServers: { jarvis }, permissionMode: "default", includePartialMessages: true,
    canUseTool: async (name, input, { signal }) =>
      await jarvisGate(name, input, signal)
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Jarvis declined this tool call." },
  },
});
// Queue payload: {type:"user",message:{role:"user",content:text},
//                 parent_tool_use_id:null,session_id:""}
// Send a second queued user message after receiving the first result.
```

**Claude model IDs:** `haiku` → `claude-haiku-5-5` (voice default), `sonnet` → `claude-sonnet-5-5`, `opus` → `claude-opus-5-5`, `fable` → `claude-fable-5-2`. Local `supportedModels()` also listed `claude-fable-5-1`, `claude-fable-5`, `claude-haiku-4-5-20251001`, `claude-sonnet-5`, `claude-sonnet-4-6`, `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7`, and `claude-opus-4-6`. Inventory visibility and quota vary; the probe verified advertised models, with no entitlement test by actual generation. Latest four expose `low|medium|high|xhigh|max` locally. [Canonical IDs](https://platform.claude.com/docs/en/models/overview) · [CLI model config](https://code.claude.com/docs/en/model-config)

### Codex

- **Versions and login:** npm `@openai/codex-sdk@0.170.0` (Node ≥18); installed `codex-cli 0.169.0` and `codex login status` confirmed ChatGPT login. Launch under the same Windows account and include its normal profile and `CODEX_HOME` if overridden. Omit `apiKey`/`CODEX_API_KEY` and provider overrides for subscription mode, and let the CLI read its own login. Keep credentials on Windows. [SDK](https://github.com/openai/codex/blob/rust-v0.170.0/sdk/typescript/README.md) · [Auth](https://developers.openai.com/codex/auth)
- **Recommended for voice:** keep `codex app-server --listen stdio://` warm. Use newline-delimited JSON-RPC. Send `initialize` with `clientInfo`, wait for its response, send `initialized`. `thread/start` takes `{model,cwd,approvalPolicy:"never",sandbox:"read-only"}`. Keep `result.thread.id`. For each utterance call `turn/start` with `{threadId,input:[{type:"text",text}],effort:"low"}`. For restart use `thread/resume`. Read `item/agentMessage/delta` and reconcile with `item/completed`, then finish on `turn/completed`. Use `turn/interrupt` with the active turn ID. Generate protocol TS with `codex app-server generate-ts --out <dir>` using the deployed CLI. Stderr is diagnostic. [App Server protocol](https://developers.openai.com/codex/app-server)
- **SDK fallback for simple text:** `new Codex({config:{...}})` → `startThread(opts)` or `resumeThread(id,opts)` → `await thread.runStreamed(text,{signal})` → loop `events`. Save the ID from `thread.started`/thread.id. Handle `item.started`, `item.updated`, `item.completed`, `turn.completed`, `turn.failed`, `error`. Read `item.type==="agent_message"` text; item events are snapshots. SDK 0.170.0 spawns an exec process per turn. Use app-server for guaranteed explicit agent text deltas. `codexPathOverride` takes the real native executable on Windows. Resolve it behind the npm shim, or use the SDK's matching bundled dependency. `env` overrides the entire inherited environment, so omit it or preserve needed profile/SystemRoot/PATH values. [SDK source and examples](https://github.com/openai/codex/tree/rust-v0.170.0/sdk/typescript)
- **Noninteractive exec:** `codex exec --json --sandbox read-only -c 'approval_policy="never"' -c 'model_reasoning_effort="low"' --model gpt-6.2-sol -` with prompt on stdin. Resume with `codex exec --json --sandbox read-only -c 'approval_policy="never"' resume <id> -` (global exec flags before `resume`). Add `--skip-git-repo-check` for trusted non-repo working dirs. Omit `--ephemeral` for resume. SDK options are `model`, `modelReasoningEffort`, `workingDirectory`, `sandboxMode:"read-only"`, `approvalPolicy:"never"`, `webSearchMode:"disabled"`. Use a dedicated working directory. App-server can use `approvalPolicy:"on-request"` if the client implements approvals. Jarvis actions through MCP execute under the MCP host's authority and require its own validation and confirmations. [Noninteractive mode](https://developers.openai.com/codex/noninteractive) · [App Server approvals](https://developers.openai.com/codex/app-server)
- **MCP:** Start with one authenticated loopback Streamable HTTP endpoint for both provider adapters, or an stdio bridge to the core. Set `mcp_servers.jarvis.url` and `mcp_servers.jarvis.bearer_token_env_var` for HTTP; for stdio set `mcp_servers.jarvis.command` to the absolute Node executable, and `mcp_servers.jarvis.args` to the absolute MCP entry. Stdio MCP stdout is protocol-only. Restrict `enabled_tools`. For SDK use `new Codex({config:{mcp_servers:{jarvis:{url,bearer_token_env_var:"JARVIS_MCP_TOKEN",enabled_tools:["get_timer"]}}}})`. For CLI/app-server repeat `-c 'mcp_servers.jarvis.url="http://127.0.0.1:8766/mcp"'`, `-c 'mcp_servers.jarvis.bearer_token_env_var="JARVIS_MCP_TOKEN"'`, or pass equivalent TOML command/args overrides. Check `mcpServerStatus/list` in app-server. Experimental `thread/start.dynamicTools` is an in-client alternative with a tool-call request/response handler. [MCP configuration](https://developers.openai.com/codex/mcp) · [App Server dynamic tools](https://developers.openai.com/codex/app-server)

**Codex model IDs:** The installed app-server's visible `model/list` returned `gpt-6.2-sol` (default), `gpt-6.2-astra`, **`gpt-6.1-terra`**, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna`. The visible inventory has no `gpt-6.2-terra`. Sol, Astra, and Terra in the lead group advertised `low|medium|high|xhigh|max|ultra` with default `low`; Luna topped out at `max`. Feature/plan rollout can change what the local account lists. [Current Codex models](https://developers.openai.com/codex/models)


## 4. Android 16 / One UI 8

### Assistant role and the Side button

- **Fast path for tonight:** Export a Compose `ComponentActivity` with an intent filter for `android.intent.action.ASSIST` plus `android.intent.category.DEFAULT`. Android's assistant role can qualify an activity by this filter. This opens a normal activity and provides no system voice session or VoiceInteractionService privileges. Keep a launcher activity as a fallback.
- **Full voice integration:** Implement `JarvisVoiceService : VoiceInteractionService` with the manifest below. In `JarvisSessionService : VoiceInteractionSessionService`, override `onNewSession(args)` to return a `VoiceInteractionSession`. Use `onShow` and `onHide` to manage the interaction. Put a lightweight view in `onCreateContentView`, or open a dedicated Compose activity from the session. If embedding `ComposeView` directly, provide the required view-tree lifecycle/saved-state owners and dispose with the session. Keep the always-bound service lightweight. [Android role qualifications](https://developer.android.com/reference/androidx/core/role/RoleManagerCompat) · [Voice service](https://developer.android.com/reference/android/service/voice/VoiceInteractionService) · [Session service](https://developer.android.com/reference/android/service/voice/VoiceInteractionSessionService)

```xml
<!-- Inside <application> -->
<service android:name=".JarvisVoiceService" android:exported="true"
    android:permission="android.permission.BIND_VOICE_INTERACTION">
  <intent-filter>
    <action android:name="android.service.voice.VoiceInteractionService" />
  </intent-filter>
  <meta-data android:name="android.voice_interaction"
      android:resource="@xml/voice_interaction" />
</service>
<service android:name=".JarvisSessionService" android:exported="true"
    android:permission="android.permission.BIND_VOICE_INTERACTION" />

<!-- res/xml/voice_interaction.xml -->
<voice-interaction-service xmlns:android="http://schemas.android.com/apk/res/android"
    android:sessionService="com.example.jarvis.JarvisSessionService"
    android:recognitionService=""
    android:supportsAssist="true" />
```

- Use the actual fully qualified class name. The Android 16 parser requires the `sessionService` and `recognitionService` attributes. Google's own sample uses `android:recognitionService=""` for an assistant that handles its own STT. An actual `RecognitionService` is needed when exposing a recognizer or supporting Android 11 and earlier with the full service path. The manifest bind permission protects the component and goes on the service declaration. `supportsLocalInteraction`, keyguard launch, settings activity and hotword detection metadata are optional. [Android 16 parser](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android16-release/core/java/android/service/voice/VoiceInteractionServiceInfo.java) · [AOSP sample metadata](https://android.googlesource.com/platform/development/+/refs/heads/main/samples/VoiceInteractionService/res/xml/voice_interaction.xml) · [Android 16 role application](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android16-release/services/voiceinteraction/java/com/android/server/voiceinteraction/VoiceInteractionManagerService.java)
- On Samsung, select **Settings → Apps → Choose default apps → Digital assistant app → Jarvis**, then **Settings → Advanced features → Side button → Long press → Digital assistant**. Settings labels vary by region/build. You can open `Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS` from onboarding. If long press has been reassigned, **Side button → Double press → Open app → Jarvis** opens its launcher activity. Test both the unlocked and keyguard paths on the actual S24. [Samsung Side button setup](https://www.samsung.com/uk/support/mobile-devices/how-to-customise-the-side-button-with-new-features-on-your-galaxy-phone-and-tablet/) · [One UI 8](https://www.samsung.com/us/support/answer/ANS10007435/)

### Phone actions

| Capability | Implementation and platform constraints |
| --- | --- |
| Alarm / timer | Declare `com.android.alarm.permission.SET_ALARM`. Dispatch `AlarmClock.ACTION_SET_ALARM` with `EXTRA_HOUR` (0–23), `EXTRA_MINUTES`, optional `EXTRA_MESSAGE`, `EXTRA_DAYS`, and `EXTRA_SKIP_UI=true`. For `ACTION_SET_TIMER` use `EXTRA_LENGTH` in seconds. Launch from a visible activity or allowed voice session and catch `ActivityNotFoundException`. The installed clock handles state and confirmation UI. `SCHEDULE_EXACT_ALARM` is for scheduling your own alarms. [AlarmClock](https://developer.android.com/reference/android/provider/AlarmClock) |
| Dial / call | `ACTION_DIAL` with `Uri.fromParts("tel",number,null)` opens the dialer without a call permission. `ACTION_CALL` requires manifest + runtime `CALL_PHONE` and places a regular call. For emergency numbers use the dialer. Resolve ambiguous contacts in UI and use `READ_CONTACTS` only if querying the address book. [Phone intents](https://developer.android.com/guide/components/intents-common#Phone) |
| Send SMS | Declare/request `SEND_SMS` and use `getSystemService(SmsManager::class.java).createForSubscriptionId(subId)` on dual SIM. Use `sendTextMessage` or `divideMessage` + `sendMultipartTextMessage`, with a sent-result PendingIntent. The OS treats `SEND_SMS` as hard restricted, so the installer must allowlist it even for sideloading. For the development APK use ordinary `adb install -r …`; `--restrict-permissions` explicitly disables installer allowlisting. Verify the grant on the target. Fallback `ACTION_SENDTO` with `smsto:` and `sms_body` opens a draft. Confirm recipient and text before sending. [Permission flags](https://developer.android.com/reference/android/Manifest.permission#SEND_SMS) · [SmsManager](https://developer.android.com/reference/android/telephony/SmsManager) |
| Flashlight | Find a rear camera supporting `FLASH_INFO_AVAILABLE`, then use `CameraManager.setTorchMode(cameraId,on)`. Use `TorchCallback` for truth and handle unavailable/in-use/disconnected hardware. Avoid opening the camera just for torch. The QR scanner separately needs `CAMERA`. [CameraManager](https://developer.android.com/reference/android/hardware/camera2/CameraManager#setTorchMode(java.lang.String,boolean)) |
| DND | Declare `ACCESS_NOTIFICATION_POLICY`, send the user to `ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS`, check `isNotificationPolicyAccessGranted`. For target 36, `setInterruptionFilter` activates/deactivates an app-owned automatic rule. Other rules and user DND can still keep DND on. Prefer an explicit named `AutomaticZenRule` when exposing a persistent Jarvis mode. [API 35+ DND changes](https://developer.android.com/about/versions/15/behavior-changes-15#dnd) |
| Media | Use platform `MediaSessionManager.getActiveSessions(ComponentName(context,JarvisNotificationListener::class.java))` once Notification Access is enabled. Pick a playing session, call `transportControls.play/pause/skipToNext` where supported, and read state/metadata. Handle no session and stale controllers. [MediaSessionManager](https://developer.android.com/reference/android/media/session/MediaSessionManager) |
| Launch by label | Declare manifest `<queries>` with a `MAIN`/`LAUNCHER` intent. Resolve via `queryIntentActivities`, use activity `loadLabel()`, normalize and disambiguate, then launch the chosen explicit component. Starting an app from the background is subject to activity-launch restrictions. Use the visible assistant UI or a notification action when needed. [Package visibility](https://developer.android.com/training/package-visibility/declaring) · [Activity launch rules](https://developer.android.com/guide/components/activities/secure-bal) |

**Notifications:** Extend `NotificationListenerService`. Declare an exported service protected by `android.permission.BIND_NOTIFICATION_LISTENER_SERVICE` with action `android.service.notification.NotificationListenerService`. Open `Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS` and let the user opt in. If a local-file install is gated, Android requires confirmation in **App info → ⋮ → Allow restricted settings** before the access toggle. Read `activeNotifications` after `onListenerConnected`, then handle `onNotificationPosted/Removed`. Offload processing and filter apps locally. Android 15+ can redact OTPs for ordinary listeners. [Listener API](https://developer.android.com/reference/android/service/notification/NotificationListenerService) · [Android 16 restricted settings](https://source.android.com/docs/compatibility/16/android-16-cdd) · [OTP redaction](https://developer.android.com/about/versions/15/behavior-changes-all)

### Microphone at target 36

Declare `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MICROPHONE` and runtime `RECORD_AUDIO`, plus `android:foregroundServiceType="microphone"` on the recording service. Request permission from visible UI, launch the FGS there, and promptly publish a notification with the microphone service type using `ServiceCompat.startForeground`. It can keep recording when the user leaves the UI. Ask for `POST_NOTIFICATIONS` separately for normal notification visibility. A background start without an applicable exemption can throw `ForegroundServiceStartNotAllowedException` or `SecurityException` even when the runtime grant is shown as present. [FGS types](https://developer.android.com/develop/background-work/services/fgs/service-types) · [While-in-use checks](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)

For a normal app, **a microphone wake-word FGS cannot start from `BOOT_COMPLETED`** at this target. The active `VoiceInteractionService` is system-bound and documented as a while-in-use exemption. Treat its lifecycle as a separate path and verify recording on the selected S24 lockscreen and after reboot/unlock. OEM DSP enrollment for a custom third-party phrase is device-dependent. Ship the side-button/PTT path first, and an optional user-started foreground wake listener after testing power draw and microphone coexistence. [Android 14–16 FGS changes](https://developer.android.com/develop/background-work/services/fgs/changes) · [Voice service lifecycle](https://developer.android.com/reference/android/service/voice/VoiceInteractionService) · [Audio sharing priorities](https://developer.android.com/media/platform/sharing-audio-input)

### Discovery, pairing and toolchain

- **LAN:** `INTERNET`; advertise `_jarvis._tcp` on desktop LAN, discover/resolve with `NsdManager`. Prefer `registerServiceInfoCallback(DiscoveryRequest, …)` when the T extension level supports it, otherwise `discoverServices` + resolve/callback. Handle lost services, DHCP and Wi-Fi client isolation. TXT contains version/name only. Verify one-time pairing token and server identity separately. Android 16 local-network blocking is opt-in for testing. Android 17 introduces target-specific local network permission requirements. [NSD](https://developer.android.com/reference/android/net/nsd/NsdManager) · [Local network permission](https://developer.android.com/privacy-and-security/local-network-permission)
- **Tailscale:** Use the Android Tailscale app and Windows node on the same allowed tailnet. Pair via QR/manual `100.x.y.z:port` or MagicDNS. mDNS discovery is a LAN path. For direct connections the Windows listener/firewall must accept the Tailscale interface and tailnet policy must permit the port. For HTTPS/WSS with standard certificates, prefer Tailscale Serve for the Android-facing loopback listener and use the machine's full tailnet DNS name in the QR. Windows Serve setup requires an admin terminal and enabled tailnet HTTPS. Keep the desktop IPC endpoint distinct. [MagicDNS](https://tailscale.com/docs/features/magicdns) · [Multicast status](https://github.com/tailscale/tailscale/issues/1013) · [Serve](https://tailscale.com/docs/features/tailscale-serve)
- **QR:** Fastest implementation with zero Play Services dependency is `com.journeyapps:zxing-android-embedded:4.3.0` using `ScanContract`, QR-only and camera permission. For integrated Compose UI, use `androidx.camera:camera-camera2`, `camera-lifecycle` and `camera-view` **1.6.2** with bundled `com.google.mlkit:barcode-scanning:17.3.0` (~2.4 MB). Bundled model is available offline without the Play Services download path. Analyze `STRATEGY_KEEP_ONLY_LATEST`, close each `ImageProxy` on completion, stop after one valid code. [ZXing Embed](https://github.com/journeyapps/zxing-android-embedded) · [CameraX version](https://developer.android.com/jetpack/androidx/releases/camera) · [Bundled ML Kit](https://developers.google.com/ml-kit/vision/barcode-scanning/android)
- **Current stable, built locally:** AGP `com.android.application` **9.5.1**, Kotlin and Compose compiler plugin `org.jetbrains.kotlin.plugin.compose` **2.4.21**, Compose BOM `androidx.compose:compose-bom:2026.09.00`, Gradle **9.9.1**, Activity Compose **1.13.0**, JDK **21.0.12.1**. Pin **`compileSdk=37`, `targetSdk=36`**. With compile SDK 36 the current BOM failed AAR metadata validation. A minimal Compose APK passed `assembleDebug` on 37/36 with `org.gradle.jvmargs=-Xmx2g -Dfile.encoding=UTF-8`. Omit `org.jetbrains.kotlin.android` with AGP 9 built-in Kotlin. The JetBrains standalone Kotlin plugin matrix lists 9.7.0 as its latest fully supported Gradle for Kotlin 2.4.21. The verified configuration uses AGP built-in Kotlin plus the Compose compiler plugin. [AGP](https://developer.android.com/build/releases/agp-9-5-0-release-notes) · [Built-in Kotlin](https://developer.android.com/build/migrate-to-built-in-kotlin) · [Kotlin and Compose compiler](https://kotlinlang.org/docs/compose-compiler-migration-guide.html) · [KGP matrix](https://kotlinlang.org/docs/gradle-configure-project.html) · [Compose BOM](https://developer.android.com/develop/ui/compose/bom) · [Gradle 9.9.1 and Java](https://docs.gradle.org/current/userguide/compatibility.html)


## 5. Tauri 2 on Windows 11

### Version pins

Stable registry versions verified on 2026-11-18. Rust crates below declare MSRV 1.90 where applicable. Installed Rust 1.93 meets those declarations. Build with the x86_64 MSVC toolchain, Windows SDK and WebView2 Runtime. Commit lockfiles when implementing. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) · [Tauri releases](https://v2.tauri.app/release/)

| Capability | Cargo crate / version | npm package / version |
| --- | --- | --- |
| Core | `tauri 2.12.6` + `tauri-build 2.7.5` build-dependency | `@tauri-apps/api 2.12.5`, `@tauri-apps/cli 2.12.5` |
| Sidecar | `tauri-plugin-shell 2.6.0` | `@tauri-apps/plugin-shell 2.6.0`, optional for a Rust-owned sidecar |
| Global shortcut | `tauri-plugin-global-shortcut 2.4.1` | `@tauri-apps/plugin-global-shortcut 2.4.1` |
| Tray | `tauri` feature `tray-icon` | `@tauri-apps/api/tray` |
| Autostart | `tauri-plugin-autostart 2.7.0` | `@tauri-apps/plugin-autostart 2.7.0` |
| Single instance | `tauri-plugin-single-instance 2.5.5` | Rust |
| Notifications | `tauri-plugin-notification 2.8.1` | `@tauri-apps/plugin-notification 2.8.1` |
| Updater | `tauri-plugin-updater 2.14.1` | `@tauri-apps/plugin-updater 2.14.1`, `@tauri-apps/plugin-process 2.4.0` if relaunching from JS |
| Direct DWM effects, optional | `window-vibrancy 0.8.1` | Use Tauri's Window API for built-in effects |

### Overlay and native controls

```json
{
  "label": "overlay",
  "width": 460,
  "height": 140,
  "decorations": false,
  "transparent": true,
  "shadow": false,
  "alwaysOnTop": true,
  "skipTaskbar": true,
  "resizable": false,
  "visible": false,
  "focus": false
}
```

- Make `html, body, #root` transparent with zero margin, then give the actual overlay panel its own contrast and background. Add `"windowEffects":{"effects":["acrylic"]}` if real backdrop blur is wanted. Acrylic samples what is behind the window. Mica is a wallpaper-derived backdrop for larger surfaces. Prefer Tauri's built-in effect first. `window-vibrancy` can apply the same Windows effects through native calls if finer control is needed. A translucent CSS panel gives a fallback when transparency effects are disabled or unsupported. [Window config](https://v2.tauri.app/reference/config/#windowconfig) · [Window effects](https://v2.tauri.app/reference/javascript/api/namespacewindow/#seteffects) · [window-vibrancy](https://docs.rs/window-vibrancy/0.8.1/window_vibrancy/)
- Test acrylic with shadows off, multi-monitor DPI, RDP, Transparency Effects disabled and keyboard focus transitions. WebView alpha and shadow/decoration combinations can produce borders or black backgrounds. Set DPI-aware size/position using monitor work area and clamp on display changes. Use `setIgnoreCursorEvents(true)` only for passive UI because it affects the whole window. Show without stealing focus during PTT, and explicitly focus for text entry. Avoid assuming topmost appears over the secure desktop or exclusive fullscreen. [Window API](https://v2.tauri.app/reference/javascript/api/namespacewindow/) · [Windows border issue](https://github.com/tauri-apps/tauri/issues/12285)
- **PTT:** Register a configurable chord from Rust with `GlobalShortcutExt::on_shortcut`. `event.state == ShortcutState::Pressed` opens capture, `Released` ends it. Keep KWS/PTT independent of WebView focus, ignore duplicate presses, handle conflicts and add a timeout/release recovery for sleep or lost focus/device events. Support tray UI and a toggle fallback if Windows or another app owns the chord. [Global Shortcut](https://v2.tauri.app/plugin/global-shortcut/) · [Rust event type](https://docs.rs/tauri-plugin-global-shortcut/2.4.1/tauri_plugin_global_shortcut/)
- **Tray/autostart:** Build `TrayIconBuilder` with show, listen/mute and quit. Hide on UI close and explicitly exit on Quit. Register single-instance first and bring up the existing settings/overlay on a second launch. Start hidden with a `--background` autostart arg and let the user switch it off. Verify toast behavior after NSIS install, including Windows app identity. Set capabilities only for APIs React actually calls. [Tray](https://v2.tauri.app/learn/system-tray/) · [Single instance](https://v2.tauri.app/plugin/single-instance/) · [Autostart](https://v2.tauri.app/plugin/autostart/) · [Notifications](https://v2.tauri.app/plugin/notification/)

### Ship stock Node plus files

**Default:** Official Node **24.22.3 x64** `node.exe` (93,944,648 B), JS entry and production dependencies on disk. Verified the executable's checksum and loaded Sherpa 2.0.1 with it on this PC. The Win x64 Sherpa platform package contains ~23 MB of native DLLs/addon. [Direct executable](https://nodejs.org/dist/v24.22.3/win-x64/node.exe) · [Signed checksums](https://nodejs.org/dist/v24.22.3/SHASUMS256.txt.asc) · [Release](https://nodejs.org/en/blog/release/v24.22.3)

1. Copy Node to `src-tauri/binaries/jarvis-node-x86_64-pc-windows-msvc.exe`. Set `bundle.externalBin:["binaries/jarvis-node"]`. Stage `core/main.cjs` and its sibling `core/node_modules/` as resources. Use your JS bundler for app code. Keep `sherpa-onnx-node`, `sherpa-onnx-win-x64`, `onnxruntime-node` if used, and provider SDKs with platform executables external to the JS bundle. Run Windows x64 production dependency staging with optional dependencies and relevant install scripts. Keep vendor JS package resolution and .node/.dll layouts together.
2. Resolve the absolute entry through `app.path().resolve("core/main.cjs", BaseDirectory::Resource)`. From Rust, `app.shell().sidecar("jarvis-node")?.arg(&entry).current_dir(app_data).set_process_group(true).kill_on_drop(true).spawn()?`. Preserve the child handle and drain both output streams. Shell plugin uses `CREATE_NO_WINDOW` on Windows. Delay requests until a ready/health handshake. Shut down gracefully, then kill the process tree on timeout. Run the sidecar as the current user for the saved provider logins. No renderer shell capability is needed for this Rust-owned spawn.
3. Store config and user-downloaded weights in `app_local_data_dir()` / `app_data_dir()`, and log diagnostics to an app log path. Keep heavy model archives out of NSIS and clear temporary archives after successful extraction. Smoke-test native imports in the packaged folder, on a fresh account with no dev PATH or preinstalled Node. If both speech addon stacks are used, run them in separate processes to avoid the Windows ONNX DLL conflict in section 2. Include Node and upstream license notices. [Tauri sidecars](https://v2.tauri.app/develop/sidecar/) · [Resource resolution](https://v2.tauri.app/develop/resources/) · [Windows process group source](https://docs.rs/tauri-plugin-shell/2.6.0/src/tauri_plugin_shell/process/mod.rs.html)

| Packaging | Native addon implications |
| --- | --- |
| Stock Node + resources | Standard N-API/package resolution, handles DLLs and provider subprocesses. Lowest integration effort. |
| Node SEA | Works with an external dependency tree via `createRequire`, or embed assets, extract native binaries/DLLs to disk and call `process.dlopen`. Requires a bundled single entry, build-time injection, handling of on-disk siblings, and signing after injection. Extra plumbing with addon's dynamic loaders. [Node SEA docs](https://nodejs.org/docs/latest-v24.x/api/single-executable-applications.html) |
| Bun **1.4.4** `bun build --compile` | Supports directly required N-API `.node` embedding and AOT asset folders for DLL siblings. Dynamic package lookup and provider executables need explicit inclusion/extraction. Claude Agent SDK specifically documents an extraction path for its native CLI. Treat Sherpa/ORT end-to-end support as requiring a Windows packaged test. [Bun executables](https://bun.sh/docs/compiler/executables) · [Claude SDK Bun caveat](https://code.claude.com/docs/en/agent-sdk/typescript) |

### NSIS

```json
{
  "bundle": {
    "active": true,
    "targets": ["nsis"],
    "icon": ["icons/icon.ico"],
    "externalBin": ["binaries/jarvis-node"],
    "resources": { "resources/core/": "core/" },
    "windows": {
      "webviewInstallMode": { "type": "downloadBootstrapper", "silent": true },
      "nsis": { "installMode": "currentUser" }
    }
  }
}
```

Build with `npm run tauri build -- --target x86_64-pc-windows-msvc --bundles nsis`. Stage files before invoking Tauri. Use `offlineInstaller` for WebView2 if a first install must work offline and can absorb its installer size. Test install/uninstall and upgrade while the tray/sidecar is alive. Use optional NSIS `installerHooks` for deployment-specific actions. Check VC++ runtime for native DLLs on a clean machine. For app updates, enable `bundle.createUpdaterArtifacts:true`, configure updater HTTPS `endpoints` and `pubkey`, and publish the installer and updater signature with the manifest. Tauri updater signature and Windows Authenticode signing are separate. [NSIS](https://v2.tauri.app/distribute/windows-installer/) · [Bundle config](https://v2.tauri.app/reference/config/#bundleconfig) · [Updater](https://v2.tauri.app/plugin/updater/)


## 6. T3 Code integration

**Installed CLI:** `%USERPROFILE%\.t3\bin\t3.cmd`, `v0.1.10-nightly.20261116.4787`. The launcher runs the desktop app's bundled CLI and defaults `T3CODE_HOME` to `%USERPROFILE%\.t3`. `t3 status` reported **service not installed, T3 Connect on, LAN off**. The running desktop server answered read-only list/show. `status --json` has top-level `{service,connect,lan}` and reports configuration. A background service is unnecessary while the desktop server is active. Prefer the checked-in versioned contract and recheck after updates. [Nightly tag](https://github.com/pingdotgg/t3code/tree/v0.1.10-nightly.20261116.4787) · [Thread CLI source](https://github.com/pingdotgg/t3code/blob/b5554ac8114f2ce7ce8b5973690ccb8cbb248efd/apps/server/src/cli/thread.ts)

### Projects and provider selection

- **Project identity:** A T3 project has an opaque UUID, title and workspace root. The CLI matches an ID or a path inside a registered project, including `.` when called from its root. The path resolver handles real paths and Git worktrees. Prefer the UUID when ambiguous. Here **Jarvis** is `<project-uuid>` at `%USERPROFILE%\.t3\projects\jarvis`.
- **Project discovery:** This build has no `t3 project list` subcommand. The project commands are `add`, `remove`, and `rename`. Read the desktop sidebar, or in a T3-authorized MCP client use `t3_project_list({cursor:0,limit:100})` → `{projects:[{id,title,workspaceRoot,defaultModelSelection,...}],nextCursor:null|number}`. Follow `nextCursor`. The installed CLI itself calls this MCP tool to resolve path/ID for `thread list/start`. The server uses an authenticated loopback `/mcp` route with orchestration scope. Reuse an authorized connection. [Project CLI source](https://github.com/pingdotgg/t3code/blob/b5554ac8114f2ce7ce8b5973690ccb8cbb248efd/apps/server/src/cli/project.ts) · [MCP transport](https://github.com/pingdotgg/t3code/blob/b5554ac8114f2ce7ce8b5973690ccb8cbb248efd/docs/orchestration-v2/orchestrator-mcp-server.md)
- **Standalone fallback:** Let the user select a known workspace root. If broad project discovery is required immediately, this nightly supports a locally verified read-only SQLite metadata query. Treat the schema as version-specific and fall back to manual path on mismatch. Read only the three selected columns. [Database path](https://github.com/pingdotgg/t3code/blob/b5554ac8114f2ce7ce8b5973690ccb8cbb248efd/apps/server/src/config.ts) · [Project projection](https://github.com/pingdotgg/t3code/blob/b5554ac8114f2ce7ce8b5973690ccb8cbb248efd/apps/server/src/orchestration-v2/ProjectStore.ts)

```ts
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
const db = new DatabaseSync(join(t3Home, "userdata", "statev2.sqlite"), { readOnly: true });
try {
  const projects = db.prepare(`
    SELECT project_id AS id, title, workspace_root AS workspaceRoot
    FROM projection_projects
    WHERE deleted_at IS NULL AND archived_at IS NULL
    ORDER BY title
  `).all();
  // Returns an array of { id, title, workspaceRoot }.
} finally {
  db.close();
}
```

- **Provider choice:** `--provider` is a configured **provider instance ID** and must accompany `--model`. Local read-only catalog returned `codex` and Claude instances `claudeAgent`, `claudeAgent_2`, and `claudeAgent_claude_2`. The last was present on an existing Jarvis thread. Discover configured IDs from the catalog when available or use list output and an explicit setting. Choose `codex / gpt-6.2-sol` or `claudeAgent_claude_2 / claude-opus-5-5` as known-shape examples. The CLI exposes provider/model selection directly. It has no start flag for reasoning effort in this build.

### Read and run contracts

The following start/send examples are for implementation. During research only help, status, project listing and read-only thread commands ran. Launches and sends below have side effects.

```powershell
$t3 = "$env:USERPROFILE\.t3\bin\t3.cmd"
$project = "$env:USERPROFILE\.t3\projects\jarvis"
& $t3 thread list --project $project --json
& $t3 thread show --messages 0 --json $threadId
& $t3 thread show --messages 20 --json $threadId

# Future usage, with an explicit user request to start/send
$prompt | & $t3 thread start --json --provider codex --model gpt-6.2-sol $project -
$prompt | & $t3 thread send --json $threadId -
```

| Command | JSON output shape |
| --- | --- |
| `thread list --project <path-or-id> --json` | Array, newest first. Row includes `{threadId,projectId,title,link,status,latestRunId,providerInstanceId,model,runtimeMode,interactionMode,itemCount,createdAt,updatedAt,...}`. CLI excludes subagents and collects all pages. |
| `thread show --messages N --json <threadId>` | `{thread:{threadId,projectId,status,latestRunId,activeRunId,pendingRequestCount,link,branch,worktreePath,...},messages:[{role:"user"|"assistant",runId,text}]}`. Latest N messages in chronological order. Default N=10. `N=0` returned an empty array and thread state locally. |
| `thread start --json <project> <message>` | `{threadId,projectId,runId}`, with nullable runId in schema. `--title` overrides the first-line title. Optional `--worktree <ref>` creates a checkout and `--branch` names it. |
| `thread send --json <threadId> <message>` | `{threadId,link?,messageId,runId,taskId?,status,delivery}`. CLI sends in queue mode, so an active thread keeps running. Expect `delivery:"queued"` or `"started"` in normal use. |
| Start/send with `--wait --json` | `{threadId,runId,status,reply:string|null,error:string|null}`. Exit 0 on completed, 2 on input/approval wait, 1 on a failed run. Start without wait if you need the newly allocated ID immediately. |

- **Polling:** Keep the returned run ID, and poll `thread show --messages 0 --json <threadId>` at a modest interval with backoff while preparing/starting/queued/running. Treat `waiting` or nonzero pending requests as a handoff. Thread status can reflect a newer run, especially after queueing. At completion fetch `--messages 20` and pick the last assistant row matching the requested `runId`, increasing N if needed. Use `--wait` for simpler exact-run handling or the authenticated MCP `t3_thread_wait`/`t3_thread_read` for a run-aware adapter. Stop polling on completed, failed, interrupted, cancelled or rolled_back. Keep the returned `link` for human navigation.
- **Windows invocation:** Use an explicit command path and pass models/IDs as fixed or validated arguments. Send user utterances through stdin with the `-` argument so text is never interpolated into a `.cmd` command line. Keep CLI stderr separate and check exit codes before parsing stdout. Allow for several seconds of desktop CLI overhead. Treat server-unreachable as a provider readiness error. [Thread CLI behavior](https://github.com/pingdotgg/t3code/blob/b5554ac8114f2ce7ce8b5973690ccb8cbb248efd/apps/server/src/cli/thread.ts) · [Schemas](https://github.com/pingdotgg/t3code/blob/b5554ac8114f2ce7ce8b5973690ccb8cbb248efd/packages/contracts/src/orchestratorMcp.ts)



## 1b. LOCAL LLM (revised, benchmarked on this machine)

**Default: Qwen3.6-35B-A3B, Unsloth UD-IQ4_XS, llama-server.** This supersedes §1. Tested on 2026-11-18: RTX 4070 Ti SUPER 16 GB, driver 610.88, i7-14700F, 32 GB RAM, Windows 11. It passed all 15 Jarvis cases and delivered **83.2 tok/s**, with **0.27 s TTFT for a new question on a cached 3.4k-token prefix**. A warm model processing a completely fresh 3.5k-token prompt took **4.94 s**: the sub-second target depends on prefix reuse.

Surveyed live HF trending/newest listings from Unsloth, bartowski, lmstudio-community, ggml-org and model labs, plus r/LocalLLaMA, [BFCL](https://gorilla.cs.berkeley.edu/leaderboard.html), [τ-bench](https://taubench.com/leaderboard/) and [Local Agent Bench](https://localagentbench.com/results/). BFCL's page reported an April 12 update; LAB's November 13 release explicitly excludes 30B models. These sources do not establish performance for these particular hybrid placements and quants. [Community hybrid-offload report](https://www.reddit.com/r/LocalLLaMA/comments/1tcc7h5/24_toks_from_30b_moe_models_on_an_old_gtx_1080_8/) · [Recent Qwen3.8 tool reports](https://www.reddit.com/r/LocalLLaMA/comments/1xaos52/qwen38flashnext_vs_qwen3827b_tool_calling_issues/)

**Shortlist.** Exact files, decimal GB; projector/draft files excluded unless stated. Qwen/Gemma/Muse checkpoints support vision, but the measured text configurations load no vision projector.

| Candidate | Exact HF repo / file or Ollama tag | Size | Disposition |
| --- | --- | ---: | --- |
| Qwen3.6 35B-A3B MoE | [unsloth/Qwen3.6-35B-A3B-GGUF](https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF), `Qwen3.6-35B-A3B-UD-IQ4_XS.gguf` | 17.731 GB | Winner; 35B total / 3B active, vision-capable |
| Gemma 4 26B-A4B MoE | [unsloth/gemma-4-26B-A4B-it-GGUF](https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF), `gemma-4-26B-A4B-it-UD-Q4_K_M.gguf` | 16.948 GB | Passed tool suite; slower |
| Qwen3.8 27B dense | [unsloth/Qwen3.8-27B-GGUF](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF), `Qwen3.8-27B-UD-IQ3_XXS.gguf` | 10.935 GB | Fully GPU-offloaded; missed memory lookup. Q4_K_M is 16.564 GB before cache, too large for full residency here |
| Muse Glimmer 30B | [meta-models/Muse-Glimmer-30B-GGUF](https://huggingface.co/meta-models/Muse-Glimmer-30B-GGUF), `Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf` | 16.757 GB | Excluded before download: its card says reasoning cannot be switched off |
| Qwen3.5 9B dense | [unsloth/Qwen3.5-9B-GGUF](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF), `Qwen3.5-9B-Q4_K_M.gguf` | 5.681 GB | CPU gaming fallback; vision-capable |
| Gemma 4 12B baseline | `gemma4:12b-it-q4_K_M` | 8.022 GB tag; 7.381 GB text blob | Exact Ollama text weights tested in llama-server, without projector/MTP; removed afterward |

Also screened the newer Qwen3.8 Flash-Next GGUFs: its approximately 94 GB IQ4_XS set exceeds this machine's combined memory budget. [Files](https://huggingface.co/unsloth/Qwen3.8-Flash-Next-GGUF/tree/main/UD-IQ4_XS)

**Measured results.** llama.cpp **b12499 / 401563f10**, Windows CUDA 12.4 release with matching cudart DLLs. Three warm-model requests with different early nonces forced fresh prefill; a fifth request changed only the last question to test prefix reuse. Twelve real tool schemas; exact prompts were ~3,038 tokens for Gemma and ~3,474 for Qwen. Thinking off, temperature 0, seed 42, up to 192 output tokens. Rates/TTFT below are medians of the three fresh runs; shared-prefix TTFT is one additional run. GPU measurements were rerun after contention; the harness aborts its server if another Ollama GPU model or ComfyUI job starts.

| Model / tested configuration | Prompt tok/s | TTFT fresh / shared prefix, s | Decode tok/s | Board VRAM / process RAM, GiB | Tool scores C/A/M, out of 15 |
| --- | ---: | ---: | ---: | ---: | --- |
| **Qwen3.6 35B, 28 CPU expert layers + 4 GiB GPU expert cache, q8 KV, 16k** | **709** | **4.94 / 0.27** | **83.2** | **15.0 / 16.9** | **15 / 15 / 15** |
| Qwen3.6 35B, 22 CPU expert layers + 1 GiB expert cache, q8 KV, 16k | 801 | 4.38 / 0.33 | 58.0 | 14.1 / 17.2 | 15 / 15 / 15 |
| Gemma 4 26B, 18 CPU expert layers + 1 GiB expert cache, q8 KV, 16k | 749 | 4.11 / 0.52 | 32.2 | 13.8 / 16.9 | 15 / 15 / 15 |
| Qwen3.8 27B IQ3_XXS, all GPU, q4 KV, microbatch 128, 16k | 1,228 | 2.90 / 0.21 | 38.3 | 14.4 / 11.0 | 14 / 15 / 14 |
| Gemma 4 12B Q4_K_M, all GPU, q8 KV, 16k | 2,577 | 1.24 / — | 50.1 | ~11.9 / 8.3 | 15 / 15 / 15 |
| Qwen3.5 9B Q4_K_M, CPU-only, 4k | 57.4¹ | — / — | ~7.2¹ | No GPU weights / 7.9 | 15 / 15 / 15 |
| Retained Qwen3.5 2B Q4_K_M, Ollama CPU-only, 16k | ~207² | ~16.4 / — | ~21.8² | No GPU weights / unrecorded | 10 / 15 / 12 |

C = correct tool choice and required semantic arguments; A = schema-valid arguments; M = sensible final/multi-turn completion. The 15 cases include parallel timers/weather, process inspection, memory, contact-ID resolution, web open/search, conditional chains, ordinary chat, missing duration and injected tool content. Read-only search refinements are allowed; unrequested side effects are failures. All tool executions were mocks. This is a smoke test, not a reliability estimate or a BFCL run. The dense 27B answered a personal-memory question without searching; the 2B invented a timer duration, used a wrong duration/contact ID and sent unrequested messages. ¹CPU fallback: 1,135-token warm-up prefill; mean decode across 32 eval turns, not the three-run GPU throughput protocol. ²Two warm fresh-prompt CPU runs, excluding model load. The 12B exact-repeat cache TTFT was 0.078 s; a changed-question cache test was not run for it.

VRAM is total board usage, including roughly 4 GiB of existing desktop usage. RAM is peak process working set, including mapped GGUF pages, not just CPU expert weights. Available system RAM dipped to ~0.3 GiB in the winning run: this configuration uses nearly all remaining RAM with the currently open apps. The sweep compared expert placement, 8/16 threads, q8/q4 KV and 0/1/2/4 GiB expert caches. Flash Attention stayed on. Fewer CPU expert layers were sometimes slower because of memory pressure. All retained GGUFs passed upstream LFS SHA-256 checks.

**Context and thinking checks.** The 35B model completed the CPU→contact lookup→SMS mock chain at 13,981 prompt tokens in a 16k context. It also passed at **27,991 prompt tokens in 32k**, using the launch below with `-c 32768 --n-cpu-moe 30` (all other flags unchanged). The 28k initial prefill took 35.5 s; subsequent full tool turns took 0.65–1.31 s, decoding at 44–51 tok/s. That run peaked at 14.6 GiB board VRAM and 16.2 GiB process RAM. Both thinking-off and thinking-on requests returned 703 for 37×19; a reasoning field appeared only when enabled.

**Runtime and launch.** Use standalone llama-server. Ollama **0.40.16** actually embeds llama-server and inherits `LLAMA_ARG_N_CPU_MOE` / `LLAMA_ARG_OVERRIDE_TENSOR`, so expert offload is technically possible through runner environment variables; its native request options expose layer-level `num_gpu`, not equivalent per-model expert/cache controls. Direct launch makes each model's placement explicit and leaves the router/embedding service independently configurable. [Ollama options](https://github.com/ollama/ollama/blob/v0.40.16/api/types.go) · [Runner environment inheritance](https://github.com/ollama/ollama/blob/v0.40.16/llm/llama_server.go) · [llama.cpp release](https://github.com/ggml-org/llama.cpp/releases/tag/b12499)

```powershell
& "$env:USERPROFILE\.jarvis-llm\llama.cpp\llama-server.exe" `
  -m "$env:USERPROFILE\.jarvis-llm\models\Qwen3.6-35B-A3B-UD-IQ4_XS.gguf" `
  --alias jarvis --host 127.0.0.1 --port 18080 --jinja `
  -ngl all --n-cpu-moe 28 --moe-cache-mib 4096 `
  -c 16384 -np 1 -fa on -ctk q8_0 -ctv q8_0 `
  -t 8 -tb 8 -b 1024 -ub 512 `
  --cache-ram 1024 --ctx-checkpoints 2 --fit off --perf
```

This keeps attention, shared/dense layers and KV on GPU; expert weights from the first 28 layers live in RAM, with a 4 GiB GPU cache. Start once and warm at app launch. Keep the system/tool prefix stable and append changing context near the end. Run the Ollama router/embedding calls on CPU while this model occupies the GPU. Native vision requires a matching `mmproj` and additional memory; screenshot understanding was not benchmarked or enabled in this launch.

**Node request.** Use `POST http://127.0.0.1:18080/v1/chat/completions`:

```js
const tools = [{ type: "function", function: {
  name: "get_weather", description: "Current weather in a city",
  parameters: { type: "object", properties: { city: { type: "string" } },
    required: ["city"], additionalProperties: false }
}}];
const response = await fetch("http://127.0.0.1:18080/v1/chat/completions", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "jarvis", messages, tools, tool_choice: "auto",
    stream: true, max_tokens: 512, temperature: 0, top_p: 1, top_k: 20, min_p: 0,
    chat_template_kwargs: { enable_thinking: false } })
});
```

Parse SSE `data:` frames. Accumulate streamed `tool_calls` by index/ID; parse `function.arguments` as JSON and validate it. Append the complete assistant tool-call message, then `{role:"tool", tool_call_id:call.id, content:JSON.stringify(result)}` for each result, and call again with the same tools. Speak only content deltas. Set `chat_template_kwargs.enable_thinking:true` for optional reasoning and keep its reasoning field out of TTS. Temperature 0 is the tested tool setting; for freer conversation the Qwen card recommends temperature 0.7, top_p 0.8, top_k 20. [Model controls](https://huggingface.co/Qwen/Qwen3.6-35B-A3B)

**Gaming fallback: Qwen3.5 9B Q4_K_M, CPU-only.** It preserves the 15-case tool behavior while freeing GPU weights, but **~7.2 tok/s misses the 25 tok/s voice target**. Stop the main server before switching; the fallback uses the same endpoint, alias and request format:

```powershell
& "$env:USERPROFILE\.jarvis-llm\llama.cpp\llama-server.exe" `
  -m "$env:USERPROFILE\.jarvis-llm\models\Qwen3.5-9B-Q4_K_M.gguf" `
  --alias jarvis --host 127.0.0.1 --port 18080 --jinja `
  --device none -ngl 0 -c 4096 -np 1 `
  -fa on -ctk q8_0 -ctv q8_0 -t 8 -tb 8 -b 1024 -ub 512 `
  --cache-ram 1024 --ctx-checkpoints 2 --fit off --perf
```

**Artifacts/storage.** Retained both recommended GGUFs in `%USERPROFILE%\.jarvis-llm\models\`; removed the losing 26B/27B files and `ollama rm gemma4:12b-it-q4_K_M`. Kept `qwen3.5:2b-q4_K_M` and `embeddinggemma-2:270m-q8_0-text` in Ollama. A brief initial concurrent-download disk-floor breach was corrected by removing the completed baseline; final free disk: **25.7 GB**. Rerunnable scripts, full transcripts, timing JSON, hash receipts and launchers are in `%USERPROFILE%\.jarvis-llm\bench\`. Run `python ...\bench\run.py --model jarvis --file Qwen3.6-35B-A3B-UD-IQ4_XS.gguf --cpu-moe 28 --cache-mib 4096 --threads 8 --mode all`. No model server is left running after the benchmarks.
