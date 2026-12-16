/**
 * Script Argus adds to the Google Voice page (before the page's own scripts run, via CDP). It runs in the
 * page, so it is plain browser JavaScript kept as a string.
 *
 *  • Microphone: every getUserMedia audio request is pinned to VB-CABLE's "CABLE Output", which carries only
 *    Argus's voice. If the cable isn't there the request fails: Google Voice never gets a real microphone.
 *  • Hearing the call: the other person's audio is taken straight from the call's incoming WebRTC track,
 *    resampled to 16 kHz mono by WebAudio, and handed to Argus through the `__jarvisPcm` binding as base64
 *    PCM s16le. Nothing is played: the browser runs with --mute-audio, and this listener's own output is a
 *    zero-gain node. So no call audio reaches the PC's speakers, headphones, or the cable.
 *
 * window.__jarvisAudio() reports what the hooks see (for status and tests).
 * window.__jarvisDtmf(keys) sends phone-menu keys out of band (RFC 4733) on the live call, when its WebRTC
 * connection offers telephone events; false when it can't (Argus then plays the tones in-band).
 */
export const BINDING = "__jarvisPcm";

export const INPAGE_SCRIPT = String.raw`(() => {
  if (window.__jarvisHooked) return;
  window.__jarvisHooked = true;
  const CABLE = /^CABLE Output\b/i;
  const st = { micRequests: 0, micMissing: false, micLabel: "", tracks: 0, pcs: 0, listening: false, frames: 0 };
  window.__jarvisAudio = () => ({ ...st, pcStates: pcs.map((p) => p.connectionState) });
  const pcs = [];

  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    const gum = md.getUserMedia.bind(md);
    const cableId = async () => {
      const list = await md.enumerateDevices();
      const d = list.find((x) => x.kind === "audioinput" && CABLE.test(x.label));
      return d ? { id: d.deviceId, label: d.label } : null;
    };
    md.getUserMedia = async (c) => {
      if (c && c.audio) {
        st.micRequests++;
        const cab = await cableId();
        if (!cab) {
          st.micMissing = true;
          throw new DOMException("Argus: VB-CABLE (CABLE Output) not found", "NotFoundError");
        }
        st.micMissing = false;
        st.micLabel = cab.label;
        c = { ...c, audio: { deviceId: { exact: cab.id }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } };
      }
      return gum(c);
    };
  }

  let ctx = null;
  let current = null;
  const b64 = (i16) => {
    const u8 = new Uint8Array(i16.buffer);
    let s = "";
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // Let go of the listener: nothing keeps running (or calling the binding 15 times a second) between calls, and the
  // audio element, its stream and the WebAudio nodes can be freed. With idle, the AudioContext is suspended too (the
  // next listen() resumes it).
  const stopListening = (idle) => {
    const c = current;
    current = null;
    st.listening = false;
    if (c) {
      try { c.sp.onaudioprocess = null; } catch (e) {}
      for (const n of [c.src, c.sp, c.zero]) { try { n.disconnect(); } catch (e) {} }
      try { c.el.pause(); c.el.srcObject = null; } catch (e) {}
    }
    if (idle && ctx && ctx.state === "running") ctx.suspend().catch(() => {});
  };
  const listen = (track, pc) => {
    st.tracks++;
    try {
      ctx = ctx || new AudioContext({ sampleRate: 16000 });
      stopListening(false);
      const stream = new MediaStream([track]);
      // Chromium only feeds a remote WebRTC track into WebAudio while a media element plays it (muted is fine).
      const el = new Audio();
      el.muted = true;
      el.srcObject = stream;
      el.play().catch(() => {});
      const src = ctx.createMediaStreamSource(stream);
      const sp = ctx.createScriptProcessor(1024, 1, 1);
      const zero = ctx.createGain();
      zero.gain.value = 0;
      sp.onaudioprocess = (e) => {
        const f = e.inputBuffer.getChannelData(0);
        const out = new Int16Array(f.length);
        for (let i = 0; i < f.length; i++) {
          const v = Math.max(-1, Math.min(1, f[i]));
          out[i] = v < 0 ? v * 32768 : v * 32767;
        }
        st.frames++;
        if (typeof window.${BINDING} === "function") window.${BINDING}(b64(out));
      };
      src.connect(sp);
      sp.connect(zero);
      zero.connect(ctx.destination);
      ctx.resume().catch(() => {});
      current = { src, sp, zero, el, track, pc };
      st.listening = true;
      track.addEventListener("ended", () => { if (current && current.track === track) stopListening(true); });
    } catch (e) {
      st.error = String(e);
    }
  };

  // What the call screen shows: a visible end-call control (marked so Argus can click it) and live connections.
  const END = /(end(ing)?[ _-]?call|hang[ _-]?up)/i;
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const label = (e) => ["aria-label", "title", "gv-test-id", "data-tooltip", "mattooltip"].map((a) => e.getAttribute(a) || "").filter(Boolean).join(" | ");
  window.__jarvisCall = () => {
    for (const old of document.querySelectorAll("[data-jarvis-end]")) old.removeAttribute("data-jarvis-end");
    const end = [...document.querySelectorAll("button,[role=button]")].find((b) => vis(b) && END.test(label(b)));
    if (end) end.setAttribute("data-jarvis-end", "1");
    const live = pcs.filter((p) => p.connectionState !== "closed" && p.connectionState !== "failed").length;
    const statusEl = document.querySelector(".in-call-status, [gv-test-id='in-call-status']");
    const status = statusEl ? (statusEl.textContent || "").replace(/\s+/g, " ").trim() : "";
    return {
      endButton: !!end, endLabel: end ? label(end) : "", livePcs: live, pcStates: pcs.map((p) => p.connectionState),
      listening: st.listening, micMissing: st.micMissing, status,
      ended: /call ended/i.test(status), answered: /elapsed time|\d+:\d\d/i.test(status) && !/call ended/i.test(status),
      micPeak: st.micPeak, bytesSent: st.bytesSent,
    };
  };
  // What the call actually sends: the loudest level of Argus's microphone (the cable) and bytes sent.
  st.micPeak = 0;
  st.bytesSent = 0;
  setInterval(() => {
    // A closed connection is over for good (close() fires no event): forget it, since the page makes new ones call
    // after call, and stop listening if it carried the call being heard.
    for (let i = pcs.length - 1; i >= 0; i--) {
      if (pcs[i].connectionState !== "closed") continue;
      if (current && current.pc === pcs[i]) stopListening(true);
      pcs.splice(i, 1);
    }
    for (const p of pcs) {
      if (p.connectionState !== "connected") continue;
      p.getStats().then((r) => r.forEach((x) => {
        if (x.type === "media-source" && x.kind === "audio" && typeof x.audioLevel === "number") st.micPeak = Math.max(st.micPeak, x.audioLevel);
        if (x.type === "outbound-rtp" && x.kind === "audio" && typeof x.bytesSent === "number") st.bytesSent = Math.max(st.bytesSent, x.bytesSent);
      })).catch(() => {});
    }
  }, 500);

  window.__jarvisDtmf = (keys) => {
    if (!/^[0-9*#]{1,24}$/.test(String(keys))) return false;
    for (const p of pcs) {
      if (p.connectionState !== "connected") continue;
      for (const s of p.getSenders()) {
        if (s.track && s.track.kind === "audio" && s.dtmf && s.dtmf.canInsertDTMF) {
          try { s.dtmf.insertDTMF(String(keys), 120, 80); st.dtmfSent = (st.dtmfSent || 0) + String(keys).length; return true; } catch (e) { st.dtmfError = String(e); }
        }
      }
    }
    return false;
  };

  const Orig = window.RTCPeerConnection;
  if (Orig) {
    const Hooked = function (...args) {
      const pc = new Orig(...args);
      st.pcs++;
      pcs.push(pc);
      pc.addEventListener("track", (e) => { if (e.track && e.track.kind === "audio") listen(e.track, pc); });
      return pc;
    };
    Hooked.prototype = Orig.prototype;
    Object.setPrototypeOf(Hooked, Orig);
    window.RTCPeerConnection = Hooked;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Hooked;
  }
})();`;
