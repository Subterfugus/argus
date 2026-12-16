/**
 * Keeps Windows' default speaker and microphone off the call cable (VB-Audio Virtual Cable).
 *
 * Found from the owner's logs (2026-12-03): with the Yeti and SteelSeries Sonar unplugged, Windows made
 * "CABLE Input" the default speaker and "CABLE Output" the default microphone. Every call then failed at once
 * ("Your default speaker is set to CABLE Input…"), a reminder call never reached the owner, and nothing warned.
 *
 * The owner's rule (2026-12-03): "Switch it back, unless doing so would interfere with real life audio or mic
 * (meaning... listening to my mic, which would be creepy)". So:
 *  - Speaker: when any default role (console, multimedia, communications) is CABLE Input and a real output exists,
 *    the last real default Argus saw (kept in meta) is made the default again, else a sensible real one (speakers
 *    or headphones before a monitor's HDMI audio; never a cable). What was playing into the cable, which nobody
 *    could hear, is then heard on that speaker: that is "switching it back".
 *  - Microphone: CABLE Output stops being the default only when a real mic is plugged in, AND no program other
 *    than Argus's own desktop app is recording from the default mic right now. A program recording from the
 *    default device follows it when it changes, so switching while one records would hand it the owner's real
 *    mic: that's the creepy case, and it's never done (looked at again on the next check). Argus's own voice
 *    picks a real mic by itself (desktop audio/mod.rs) and is a listener the owner switched on.
 *  - Never during a call (the call's routing owns the defaults then), and never while a Phone Link call's
 *    "put the mic back" file is waiting (winaudio.ts restoreAfterCall owns the mic then).
 *  - Google Voice's browser is untouched: its page pins every microphone request to CABLE Output by device id (gvweb/inpage.ts), not the default,
 *    so the owner's real mic never reaches a call through this.
 * Each switch is told once in plain words through the notices (so it reaches the phone too), and a call problem
 * this can't fix (no cable, no real speaker, a switch that didn't take) is told once per problem and shown in
 * Settings → Calls for me until it clears.
 */
import type { Logger } from "../util/log.ts";
import { findCable, type Endpoint, type EndpointState } from "./winaudio.ts";

/** VB-Audio's cable (and its A/B and Hi-Fi variants): never a default Argus picks, never Argus's own voice. */
export function isCableName(name: string): boolean {
  return /^CABLE(-[A-Z])?\s+(In|Out)put\b|VB-Audio\s+(Virtual\s+)?Cable|\bHi-Fi Cable\b/i.test(name);
}

/**
 * Endpoints that aren't a real speaker or microphone: loopback captures (Stereo Mix records what the speakers
 * play) and other virtual devices. Never picked on Argus's own judgement; only when the owner had made one their
 * own default (remembered).
 */
const VIRTUAL = /stereo mix|what u hear|wave out mix|loopback|steam streaming|voicemeeter|virtual/i;

/** A name Windows couldn't read comes back as the endpoint id: such an endpoint is never picked or remembered. */
function known(e: Endpoint): boolean {
  return !!e.name && e.name !== e.id;
}

/** A display's audio (HDMI / DisplayPort monitor): real, but the last choice for a speaker. */
const DISPLAY = /\b(NVIDIA|AMD|Intel\(R\)) High Definition Audio\b|\bHDMI\b|DisplayPort|Display Audio/i;
const LIKELY = /speaker|headphone|headset|earbuds|realtek|usb audio|sonar|yeti/i;

/** The real endpoint to make default: the remembered one if it's there, else speakers/headsets, else anything real. */
export function pickReal(eps: Endpoint[], flow: Endpoint["flow"], remembered?: string): Endpoint | null {
  const mine = eps.filter((e) => e.flow === flow && known(e) && !isCableName(e.name));
  const back = mine.find((e) => e.id === remembered);
  if (back) return back;
  const real = mine.filter((e) => !VIRTUAL.test(e.name));
  if (!real.length) return null;
  return real.find((e) => LIKELY.test(e.name) && !DISPLAY.test(e.name)) ?? real.find((e) => !DISPLAY.test(e.name)) ?? real[0]!;
}

export type AudioProblem = "cable-missing" | "no-speaker" | "switch-failed" | "kept-switching";

export interface AudioGuardDeps {
  log: Logger;
  get(): Promise<EndpointState>;
  /** Roles: 0 console, 1 multimedia, 2 communications. */
  set(id: string, roles: number[]): Promise<void>;
  /** Programs (exe names, lower case) recording from a capture endpoint now. Throws when it can't tell. */
  recorders(id: string): Promise<string[]>;
  /**
   * Make `id` the default mic for `roles` only if no program but Argus records from any of `watch` at that moment, asked
   * in the same step as the switch (winaudio.ts setDefaultIfQuiet). False = someone records: not set. Without it the
   * look (recorders) and the switch (set) are two PowerShell runs a second or two apart, and a program that starts
   * recording in between would be handed the real mic.
   */
  setIfQuiet?(id: string, roles: number[], watch: string[]): Promise<boolean>;
  /** meta "audio.defaults" */
  load(): string | null;
  save(json: string): void;
  raise(n: { key: string; title: string; body: string; urgent?: boolean }): void;
  /** A call is up or being set up. */
  inCall(): boolean;
  /** A Phone Link call's saved microphone is waiting to be put back (winaudio.ts RESTORE_FILE). */
  restorePending(): boolean;
  /** Calls for me is on (call problems matter only then). */
  callsWanted(): boolean;
  clock?: () => number;
}

interface Saved {
  render?: string;
  capture?: string;
  /** Problems already told (told again only after they cleared). */
  told?: AudioProblem[];
  /** Recent switches (a tug of war with something else is given up). */
  switches?: number[];
  /**
   * Given up (a tug of war): no switching until the cable leaves Windows' defaults by itself (the owner, or whatever
   * kept putting it back, picked a real device). Kept across restarts, so a restart doesn't start the fight again.
   */
  gaveUp?: boolean;
  /** When each problem was last told: one that clears and comes back is told again only after PROBLEM_RETELL_MS. */
  toldAt?: Partial<Record<AudioProblem, number>>;
}

/** A problem that cleared and came back (a flaky USB hub, a device re-enumerating) is told again only after this. */
const PROBLEM_RETELL_MS = 6 * 3600_000;

/** More switches than this in an hour: something keeps putting the cable back, so Argus stops fighting it. */
const MAX_SWITCHES_PER_HOUR = 4;

const PROBLEM_TEXT: Record<AudioProblem, string> = {
  "cable-missing": "Calls can't work: the call cable (VB-Audio Virtual Cable) isn't installed on the PC. Install it from vb-audio.com/Cable and restart the PC.",
  "no-speaker": "Calls can't work: the only speaker Windows has is the call cable. Plug in your speakers or headphones and I'll switch to them.",
  "switch-failed": "Calls can't work: Windows' default speaker is the call cable (CABLE Input) and I couldn't switch it back. Pick your speakers in Windows Sound settings.",
  "kept-switching":
    "Calls can't work: something keeps setting the call cable (CABLE Input) as Windows' default speaker, so I've stopped switching it back. If that's you, that's fine; pick your speakers in Windows Sound settings when you're done and I'll keep watch again.",
};

const ROLE_NAMES = ["console", "multimedia", "comms"] as const;

function rolesOn(def: EndpointState["render"], id: string): number[] {
  return ROLE_NAMES.map((r, i) => (def[r] === id ? i : -1)).filter((i) => i >= 0);
}

export class AudioGuard {
  private saved: Saved;
  private current: AudioProblem | null = null;
  private running: Promise<void> | null = null;
  /** A default being set right now (the call path waits for it before it routes its own audio). */
  private setting: Promise<void> | null = null;
  private stopped = false;
  private warnedGaveUp = false;

  constructor(private d: AudioGuardDeps) {
    let s: Saved = {};
    try {
      s = JSON.parse(d.load() ?? "{}") as Saved;
    } catch {}
    this.saved = s && typeof s === "object" ? s : {};
  }

  /** The call problem to show in Settings → Calls for me, in plain words (null = none known). */
  problem(): string | null {
    return this.current ? PROBLEM_TEXT[this.current] : null;
  }

  /** Look now (at start, every few minutes, and right before a call). Never throws; one check at a time. */
  check(why: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.running ??= this.run(why)
      .catch((e) => this.d.log.warn("audio defaults: check failed", { err: String(e), why }))
      .finally(() => (this.running = null));
    return this.running;
  }

  /** check(), waited for at most `ms` (Settings opening shouldn't hang on a slow PowerShell). */
  async checkWithin(why: string, ms: number): Promise<void> {
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.check(why), new Promise<void>((r) => (t = setTimeout(r, ms)))]);
    clearTimeout(t);
  }

  /**
   * Resolves once no default is being set. A call routes its own audio after this (winaudio.ts routeForCall), so a
   * switch that started just before the call can't land on top of the call's routing.
   */
  settled(): Promise<void> {
    return this.setting ?? Promise.resolve();
  }

  /** Core shutting down: no more checks, nothing more set. */
  stop(): void {
    this.stopped = true;
  }

  /** A notice; one that can't be raised (core stopping) doesn't make a switch that worked look failed. */
  private tell(n: Parameters<AudioGuardDeps["raise"]>[0]): void {
    try {
      this.d.raise(n);
    } catch (e) {
      this.d.log.debug("audio defaults: couldn't raise a notice", { err: String(e) });
    }
  }

  private now(): number {
    return this.d.clock ? this.d.clock() : Date.now();
  }

  private store(): void {
    try {
      this.d.save(JSON.stringify(this.saved));
    } catch {}
  }

  /** Nothing may be set now: a call is up or being set up, a Phone Link mic restore waits (mic only), or core stops. */
  private blocked(flow: Endpoint["flow"]): boolean {
    return this.stopped || this.d.inCall() || (flow === "capture" && this.d.restorePending());
  }

  /** Set a default, checking right before that nothing took the defaults over meanwhile. False = not set. */
  private async apply(flow: Endpoint["flow"], id: string, roles: number[], set: () => Promise<boolean | void> = () => this.d.set(id, roles)): Promise<boolean> {
    if (this.blocked(flow)) return false;
    const p = set();
    this.setting = p.then(
      () => {},
      () => {},
    );
    try {
      return (await p) !== false;
    } finally {
      this.setting = null;
    }
  }

  private async run(why: string): Promise<void> {
    if (this.blocked("render")) return;
    let st: EndpointState;
    try {
      st = await this.d.get();
    } catch (e) {
      this.d.log.debug("audio defaults: couldn't read", { err: String(e) });
      return;
    }
    // Windows' audio service restarting can answer with no endpoints at all: that says nothing (not "no cable").
    if (!st.endpoints.length) return;
    if (this.blocked("render")) return; // a call started while Windows was being asked
    const ep = (id: string | null | undefined) => st.endpoints.find((e) => e.id === id);
    const realDefault = (id: string | null | undefined) => {
      const e = ep(id);
      return !!e && known(e) && !isCableName(e.name);
    };
    // Remember the owner's own defaults while they're real, to go back to them later.
    const r = st.render.console ?? st.render.multimedia ?? st.render.comms;
    const c = st.capture.console ?? st.capture.multimedia ?? st.capture.comms;
    let changed = false;
    if (r && realDefault(r) && this.saved.render !== r) (this.saved.render = r), (changed = true);
    if (c && realDefault(c) && this.saved.capture !== c) (this.saved.capture = c), (changed = true);

    const cable = findCable(st.endpoints);
    // An endpoint whose name couldn't be read may be the cable: "isn't installed" would be a guess.
    let problem: AudioProblem | null = cable || st.endpoints.some((e) => !known(e)) ? null : "cable-missing";
    const cableRender = st.endpoints.filter((e) => e.flow === "render" && isCableName(e.name)).map((e) => e.id);
    const cableCapture = st.endpoints.filter((e) => e.flow === "capture" && isCableName(e.name)).map((e) => e.id);
    const now = this.now();
    const recent = (this.saved.switches ?? []).filter((t) => now - t < 3600_000);
    const renderRoles = [...new Set(cableRender.flatMap((id) => rolesOn(st.render, id)))].sort();
    const captureRoles = [...new Set(cableCapture.flatMap((id) => rolesOn(st.capture, id)))].sort();

    // What there is to fight over: a cable role with a real device to switch to (no real mic = the mic isn't).
    const fixable =
      (renderRoles.length > 0 && !!pickReal(st.endpoints, "render", this.saved.render)) ||
      (captureRoles.length > 0 && !!pickReal(st.endpoints, "capture", this.saved.capture));
    // A tug of war given up ends when the cable is out of the defaults without Argus (someone picked a real one).
    if (this.saved.gaveUp && !fixable) {
      this.saved.gaveUp = false;
      this.saved.switches = [];
      recent.length = 0;
      changed = true;
      this.warnedGaveUp = false;
      this.d.log.info("audio defaults: the cable is out of Windows' defaults again; watching again", { why });
    }
    if (!this.saved.gaveUp && recent.length >= MAX_SWITCHES_PER_HOUR && fixable) {
      this.saved.gaveUp = true;
      changed = true;
    }
    if (this.saved.gaveUp && !this.warnedGaveUp) {
      this.warnedGaveUp = true;
      this.d.log.warn("audio defaults: something keeps putting the call cable back; not switching until a real device is picked", { why });
    }
    const fighting = !!this.saved.gaveUp;

    // ── Speaker ──
    if (renderRoles.length) {
      const to = pickReal(st.endpoints, "render", this.saved.render);
      if (!to) problem ??= "no-speaker";
      else if (fighting) problem ??= "kept-switching";
      else {
        try {
          if (await this.apply("render", to.id, renderRoles)) {
            recent.push(now);
            changed = true;
            this.d.log.warn("audio defaults: speaker was the call cable, switched back", { to: to.name, roles: renderRoles, why });
            this.tell({
              key: `audio:speaker:${now}`,
              title: "Sound is back on your speakers",
              body: `Windows had made the call cable (CABLE Input) your speaker, so sound went nowhere and calls couldn't work. I switched it back to ${to.name}.`,
            });
          }
        } catch (e) {
          problem ??= "switch-failed";
          this.d.log.warn("audio defaults: couldn't switch the speaker back", { err: String(e), why });
        }
      }
    }

    // ── Microphone ──
    if (captureRoles.length && !fighting && !this.blocked("capture")) {
      const to = pickReal(st.endpoints, "capture", this.saved.capture);
      // No real mic: leave it. Argus's own voice says once that it can't hear (voice side).
      if (to && recent.length < MAX_SWITCHES_PER_HOUR) {
        // Who records from the cable now follows the default when it changes, on whichever role it opened, so every
        // cable endpoint holding a role is looked at. Can't tell for any of them: leave it.
        const held = cableCapture.filter((id) => rolesOn(st.capture, id).length);
        let others: string[] | null = [];
        try {
          for (const id of held) others.push(...(await this.d.recorders(id)).filter((p) => !/^(argus|jarvis)/i.test(p)));
        } catch (e) {
          others = null;
          this.d.log.debug("audio defaults: couldn't tell who is recording", { err: String(e) });
        }
        if (others === null) {
          // Can't tell who would get the real mic: leave it.
        } else if (others.length) {
          this.d.log.info("audio defaults: mic is the call cable, but a program is recording from it; not switching", { apps: others.slice(0, 5), why });
        } else {
          try {
            // Who records is asked again in the same step as the switch: one that started since the look keeps the cable.
            const quiet = this.d.setIfQuiet;
            if (await this.apply("capture", to.id, captureRoles, quiet ? () => quiet(to.id, captureRoles, held) : undefined)) {
              recent.push(now);
              changed = true;
              this.d.log.warn("audio defaults: microphone was the call cable, switched back", { to: to.name, roles: captureRoles, why });
              this.tell({
                key: `audio:mic:${now}`,
                title: "Your microphone is the default again",
                body: `Windows had made the call cable (CABLE Output) your default microphone. ${to.name} is plugged in, so I made it the default again. Nothing was recording at the time.`,
              });
            }
          } catch (e) {
            this.d.log.warn("audio defaults: couldn't switch the microphone back", { err: String(e), why });
          }
        }
      }
    }

    if (recent.length !== (this.saved.switches ?? []).length || changed) this.saved.switches = recent;

    // ── Problems: once each, while Calls for me is on; one that cleared and came back, again only after a while ──
    if (problem !== this.current) {
      if (problem) this.d.log.warn("audio defaults: calls can't work", { problem, why });
      this.current = problem;
    }
    const told = new Set(this.saved.told ?? []);
    for (const p of told) if (p !== problem) (told.delete(p), (changed = true));
    const toldAt = this.saved.toldAt ?? {};
    const last = problem ? toldAt[problem] : undefined;
    if (problem && this.d.callsWanted() && !told.has(problem) && (last === undefined || now - last >= PROBLEM_RETELL_MS)) {
      told.add(problem);
      toldAt[problem] = now;
      this.saved.toldAt = toldAt;
      changed = true;
      this.tell({ key: `audio:problem:${problem}:${now}`, title: "Calls can't work right now", body: PROBLEM_TEXT[problem], urgent: true });
    } else if (problem && !told.has(problem) && last !== undefined) {
      // Back within the quiet time: counted as told, so it isn't told the moment the quiet time ends.
      told.add(problem);
      changed = true;
    }
    this.saved.told = [...told];
    if (changed) this.store();
  }
}
