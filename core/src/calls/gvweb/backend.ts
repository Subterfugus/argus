/**
 * Calls through Google Voice on the web (the default way Argus places calls):
 *
 *   Argus's browser window (browser.ts) dials on voice.google.com (page.ts) →
 *   the other person's audio is read from the call inside the page (never played: the browser is muted) →
 *   Argus's voice is played by the desktop app into VB-CABLE "CABLE Input", whose other end
 *   "CABLE Output" is the only microphone the page can use (inpage.ts).
 *
 * No Windows default devices are changed, and nothing from the call reaches the PC's speakers or headphones.
 */
import type { CallBridgeSocket } from "../bridge.ts";
import type { CallAudio, CallLineControl } from "../session.ts";
import { cableProblem, cableState } from "../winaudio.ts";
import type { GoogleVoiceWeb, GvStatusInfo } from "./page.ts";

export interface GvBackend {
  /** Readable reason Argus can't place a Google Voice call right now, or null when it can. */
  ready(): Promise<string | null>;
  line(number: string): CallLineControl;
  /** A call ringing in from `number`: "dialling" presses Answer, and only while that number is still the caller. */
  answerLine(number: string): CallLineControl;
  audio(callId: string): CallAudio;
}

export interface GvSetupStatus extends GvStatusInfo {
  cable: "ok" | "missing" | "muted" | "listen-on" | "speaker-is-cable";
  /** The first thing the user still has to do, in plain words (none = ready). */
  problem?: string;
}

/** Settings status: browser, sign-in and cable, with the first missing piece spelled out. */
export async function gvSetupStatus(gv: GoogleVoiceWeb): Promise<GvSetupStatus> {
  const [st, c] = await Promise.all([gv.status(), cableState(false).catch(() => null)]);
  const cable: GvSetupStatus["cable"] = !c || !c.installed ? "missing" : c.speakerIsCable ? "speaker-is-cable" : c.listenOn ? "listen-on" : c.inputMuted || c.inputVolume < 0.5 ? "muted" : "ok";
  let problem: string | undefined;
  if (!st.browser) problem = "Google Voice needs the Argus app open on this PC (or Brave or Google Chrome installed).";
  else if (st.signedIn === false) problem = "Not signed in to Google Voice. Press “Sign in to Google Voice” and sign in once in the window that opens.";
  else if (st.signingIn && !st.signedIn) problem = "Sign in to Google in the window that opened.";
  else if (st.signedIn === null) problem = "Sign-in not checked yet. Press “Sign in to Google Voice” to open the window and check.";
  else if (c) problem = cableProblem(c) ?? undefined;
  else problem = "Couldn't check VB-CABLE.";
  return { ...st, cable, ...(problem ? { problem } : {}) };
}

export function gvBackend(gv: GoogleVoiceWeb, bridge: CallBridgeSocket): GvBackend {
  return {
    ready: () => gv.ready(),
    line: (number) => ({
      dial: () => gv.dial(number),
      hangup: () => gv.hangup(),
      status: () => gv.lineStatus(),
      answered: () => gv.answered(),
    }),
    answerLine: (number) => ({
      dial: () => gv.answer(number),
      hangup: () => gv.hangup(),
      status: () => gv.lineStatus(),
      // answer() resolves only once the call is up: there is no ringing to wait through.
      answered: () => true,
    }),
    audio: (callId) => new GvCallAudio(gv, bridge, callId),
  };
}

class GvCallAudio implements CallAudio {
  onFar: (pcm: Int16Array) => void = () => {};
  onLost: (why: string) => void = () => {};
  private up: CallAudio;
  private stopListening: (() => void) | null = null;

  constructor(
    private gv: GoogleVoiceWeb,
    bridge: CallBridgeSocket,
    callId: string,
  ) {
    // Uplink only: the desktop app plays Argus's voice into CABLE Input; no loopback capture.
    this.up = bridge.open(
      callId,
      async () => {
        const c = await cableState(true); // unmutes CABLE Input if needed (it carries only Argus's voice)
        const p = cableProblem(c);
        if (p) throw new Error(p);
        return { uplink: c.inputName! };
      },
      async () => {},
    );
  }

  async open(): Promise<void> {
    this.up.onLost = (why) => this.onLost(why);
    await this.up.open();
    this.stopListening = this.gv.listen(
      (pcm) => this.onFar(pcm),
      (why) => this.onLost(why),
    );
  }

  async close(): Promise<void> {
    this.stopListening?.();
    this.stopListening = null;
    await this.up.close();
  }

  play(pcm: Int16Array, sampleRate: number): void {
    this.up.play(pcm, sampleRate);
  }

  flush(): void {
    this.up.flush();
  }

  dtmf(keys: string): Promise<boolean> {
    return this.gv.dtmf(keys);
  }
}
