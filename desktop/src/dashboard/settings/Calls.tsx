import { useCallback, useEffect, useState } from "react";
import type { GvSetupStatus } from "@jarvis/protocol";
import { Button, MoreText, Select, Switch, TextInput } from "@/components/ui";
import { patchSettings, rpc, toast, useJarvis } from "@/lib/store";
import { Group, Row } from "./Settings";
import { pcName, useMainPc } from "../Satellite";
import { prettyNumber } from "@/lib/timers";
import { ScheduledCallsGroup } from "./ScheduledCalls";

const CABLE_TEXT: Record<GvSetupStatus["cable"], string> = {
  ok: "Installed",
  missing: "Not installed",
  muted: "Muted (Argus unmutes it for each call)",
  "listen-on": "“Listen to this device” is on: turn it off",
  "speaker-is-cable": "It's your default speaker: pick your normal speakers",
};

/** Settings → Calls for me: the on/off switch, how calls are placed, the length limit, and the one-time setup in plain words. */
export function CallsSection() {
  const s = useJarvis((x) => x.settings!);
  const conn = useJarvis((x) => x.conn);
  // On a PC connected to a main PC: the main PC's calling setup (Google Voice runs in the app there).
  const main = useMainPc();
  const where = pcName(main);
  const name = s.persona.name || "Argus";
  const user = s.persona.userName || "you";
  const calls = s.calls ?? { enabled: false, maxMinutes: 3 };
  const via = calls.via ?? "gvweb";
  const set = (patch: Partial<typeof calls>) => void patchSettings({ calls: { ...calls, ...patch } });

  // Your number: typed here, saved on Enter or leaving the field (core checks it and stores the dialling form).
  const [myNumber, setMyNumber] = useState(() => prettyNumber(calls.myNumber));
  const [numberError, setNumberError] = useState("");
  useEffect(() => setMyNumber(prettyNumber(calls.myNumber)), [calls.myNumber]);
  const saveNumber = () => {
    const v = myNumber.trim();
    if (v === prettyNumber(calls.myNumber) || (!v && !calls.myNumber)) return;
    setNumberError("");
    void patchSettings({ calls: { ...calls, myNumber: v } }, { onError: (m) => setNumberError(m) });
  };

  const [gv, setGv] = useState<GvSetupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    void rpc("calls.gv.status", {}, 30_000).then(setGv, () => setGv(null));
  }, []);
  useEffect(() => {
    if (conn === "connected" && via === "gvweb") load();
  }, [conn, via, load]);

  // The app's own sign-in window is open: look again until the owner has signed in there (or closed it).
  const signingIn = !!gv?.signingIn;
  useEffect(() => {
    if (!signingIn || conn !== "connected") return;
    const timer = setInterval(() => {
      void rpc("calls.gv.status", {}, 30_000).then(
        (st) => {
          setGv(st);
          if (st.signingIn) return;
          if (st.signInProblem) toast({ title: "Google Voice isn't signed in", body: st.signInProblem, level: "error" });
          else if (st.inApp && st.signedIn) toast({ title: "Google Voice is signed in", body: st.account, level: "success" }, 2500);
        },
        () => {},
      );
    }, 3000);
    return () => clearInterval(timer);
  }, [signingIn, conn]);

  const signIn = async () => {
    setBusy(true);
    try {
      const st = await rpc("calls.gv.signin", {}, 90_000);
      setGv(st);
      if (st.signedIn && !st.signingIn && !st.inApp) toast({ title: "Google Voice is signed in", body: st.account, level: "success" }, 2500);
    } catch (e) {
      toast({ title: "Couldn't open Google Voice", body: e instanceof Error ? e.message : String(e), level: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Group
        title="Errands by phone"
        description={<>{name} can call someone and talk to them for one simple errand, like “Call Mom and ask her to pick up milk and bread.”</>}
        more={
          <>
            It opens with “Hi, it's {name} calling for {user}”, answers honestly if asked whether it's an AI, sticks to the errand, and hangs up when it's
            done. Afterwards you get a short summary and the transcript in the chat and in Activity. The call audio itself isn't kept.
          </>
        }
      >
        <Row
          label="Let Argus make calls"
          hint="You approve every call to someone else on a card that shows exactly who and which number."
          more="Calls you schedule to yourself are approved when you schedule them. Off by default."
          htmlFor="calls-on"
        >
          <Switch id="calls-on" label="Let Argus make calls" checked={calls.enabled} onChange={(v) => set({ enabled: v })} />
        </Row>
        <Row
          label="Your number"
          hint={
            <>
              The only number {name} calls for the calls you schedule (wake-up, briefing, reminders).
              {numberError && <span className="row__hint-warn"> {numberError}</span>}
            </>
          }
          more={
            <>
              Only {main ? main : "this PC"}'s Settings change it, never your phone.
              {via === "phone" && " With My phone, it must be a different phone from the one placing the call."}
            </>
          }
          htmlFor="calls-my-number"
        >
          <TextInput
            id="calls-my-number"
            inputMode="tel"
            autoComplete="tel"
            placeholder="(415) 555-0100"
            value={myNumber}
            onChange={(e) => setMyNumber(e.target.value)}
            onBlur={saveNumber}
            onKeyDown={(e) => e.key === "Enter" && saveNumber()}
          />
        </Row>
        <Row
          label="Answer when I call"
          hint={
            via === "phone"
              ? `Needs calls placed with Google Voice: it's the Google Voice number that ${name} answers.`
              : `Ring ${name}'s Google Voice number from Your number and ${name} picks up.`
          }
          more={
            <>
              Anyone else who rings that number is left to ring, and reaches Google's voicemail as before. A caller's number can be faked, and {name} doesn't ask
              for a PIN: someone who fakes yours can hear about your week (calendar, reminders, to-dos) and what a lookup finds (your email included, unless “On a
              call with you” is set to reminders only), and can set reminders, list items, check-ins and calls to Your number. Nothing else is done on a call you
              made: for that {name} rings Your number back. The call runs up to 10 minutes and ends up in a chat, like the calls {name} makes to you. It keeps
              Google Voice open out of sight on {where}, and tells you if that stops working. If you ring while {name} is on another call, it
              rings you back when that call is over.
            </>
          }
          htmlFor="calls-answer-me"
        >
          <Switch
            id="calls-answer-me"
            label="Answer when I call"
            checked={calls.answerMe === true && via !== "phone"}
            disabled={!calls.enabled || !calls.myNumber || via === "phone"}
            onChange={(v) => set({ answerMe: v })}
          />
        </Row>
        <Row
          label="Answer my texts"
          hint={
            via === "phone"
              ? `Needs calls placed with Google Voice: it's the Google Voice number that ${name} reads texts on.`
              : `Text ${name}'s Google Voice number from Your number and ${name} texts back.`
          }
          more={
            <>
              Only your conversation is opened; nobody else's texts are read or answered. By text {name} can tell you about your week, look things up (unless “On
              a call with you” is set to reminders only), and set reminders, list items, check-ins and calls to Your number. A sender's number can be faked like a
              caller's, so for anything else {name} phones Your number and does it on that call. The reply always goes to Your number, so someone faking yours
              never sees it. Each text and its reply is kept in a chat called Texts. Only texts that arrive while {name} is running are answered, usually within
              half a minute; a text sent during a call is answered when the call is over. It keeps Google Voice open out of sight on {where}.
            </>
          }
          htmlFor="calls-text-me"
        >
          <Switch
            id="calls-text-me"
            label="Answer my texts"
            checked={calls.textMe === true && via !== "phone"}
            disabled={!calls.enabled || !calls.myNumber || via === "phone"}
            onChange={(v) => set({ textMe: v })}
          />
        </Row>
        <Row label="Place calls with" hint={`Google Voice runs inside ${name} on ${where}. The phone route uses your phone and Phone Link.`} htmlFor="calls-via">
          <Select id="calls-via" value={via} onChange={(e) => set({ via: e.target.value === "phone" ? "phone" : "gvweb" })}>
            <option value="gvweb">Google Voice on {where}</option>
            <option value="phone">My phone (Phone Link)</option>
          </Select>
        </Row>
        <Row label="Longest call" hint="Argus wraps up and hangs up by then, whatever happens." htmlFor="calls-max">
          <Select id="calls-max" value={String(calls.maxMinutes)} onChange={(e) => set({ maxMinutes: Number(e.target.value) })}>
            {[1, 2, 3, 5].map((m) => (
              <option key={m} value={m}>
                {m} minute{m === 1 ? "" : "s"}
              </option>
            ))}
          </Select>
        </Row>
        <Row label="Longest wait on hold" hint="On hold, Argus waits quietly (no model use) and tells you when a person picks up. The call's time limit doesn't run while it waits." htmlFor="calls-hold">
          <Select id="calls-hold" value={String(calls.maxHoldMinutes ?? 60)} onChange={(e) => set({ maxHoldMinutes: Number(e.target.value) })}>
            {[15, 30, 60, 120].map((m) => (
              <option key={m} value={m}>
                {m < 60 ? `${m} minutes` : m === 60 ? "1 hour" : "2 hours"}
              </option>
            ))}
          </Select>
        </Row>
      </Group>

      <ScheduledCallsGroup />

      {via === "gvweb" ? (
        <Group
          title={`Google Voice on ${where}`}
          description={
            gv && !gv.inApp && gv.signedIn
              ? `${name} calls from your Google Voice number, in a ${gv.browser ?? "browser"} window of its own.`
              : `${name} calls from your Google Voice number. The page runs inside the app, out of sight.`
          }
          more={`Nothing from the call plays on your speakers or headphones: ${name} hears the other person inside that page, and its voice goes in through VB-CABLE.`}
        >
          <>
              <Row
                label="Google Voice"
                hint={
                  main
                    ? `Sign in on ${main}: a window opens there.`
                    : signingIn
                      ? "Sign in to Google in the window that opened. It goes away by itself when you're done."
                      : gv?.canMoveIn && gv.signedIn
                        ? `Sign in once more, inside ${name}, and the ${gv.browser ?? "browser"} window goes away for good. Calls keep working until then.`
                        : gv?.inApp && gv.signedIn
                          ? "Runs out of sight. Closing the window it opens in only hides it again; calls keep working."
                          : "Sign in once in the window that opens. The sign-in stays inside the app, apart from your own browser."
                }
              >
                <div className="row-actions">
                  <span className="settings__value">
                    {gv == null ? "…" : gv.signedIn ? `Signed in${gv.account ? ` as ${gv.account}` : ""}` : gv.signedIn === false ? "Not signed in" : "Not checked yet"}
                  </span>
                  {!main && (
                    <Button size="sm" onClick={() => void signIn()} disabled={busy || gv?.browser === null}>
                      {busy ? "Opening…" : signingIn ? "Show the sign-in" : gv?.canMoveIn && gv.signedIn ? `Move into ${name}` : gv?.signedIn ? "Open Google Voice" : "Sign in to Google Voice"}
                    </Button>
                  )}
                </div>
              </Row>
              <Row label="VB-CABLE" hint="Carries Argus's voice into the call as Google Voice's microphone.">
                <span className="settings__value">{gv ? CABLE_TEXT[gv.cable] : "…"}</span>
              </Row>
              {gv?.problem ? <p className="settings__note settings__note--warn">{gv.problem}</p> : gv ? <p className="settings__note">Ready to call.</p> : null}
              <div className="settings__note calls-setup__lead">
                <MoreText
                  block
                  more={
                    <ol className="calls-setup">
                      <li>
                        <b>VB-Audio Virtual Cable</b> on {where} (free, from vb-audio.com/Cable). Leave “Listen to this device” off for CABLE Output. {name} doesn't
                        change your default speakers or microphone.
                      </li>
                      <li>
                        Press <i>Sign in to Google Voice</i> above and sign in to the Google account that has your Google Voice number. {name} keeps the page open out of
                        sight afterwards.
                      </li>
                      <li>Calls show your Google Voice number to the other person, unless Google Voice's anonymous caller ID is on (Google Voice → Settings → Calls).</li>
                    </ol>
                  }
                >
                  One-time setup: VB-Audio Virtual Cable, and signing in to Google Voice.
                </MoreText>
              </div>
            </>
        </Group>
      ) : (
        <Group
          title="One-time setup"
          description="The call is a normal call from your phone and your number."
          more="Its audio comes to this PC over Bluetooth, so the PC and phone need to be near each other."
        >
          <ol className="calls-setup">
            <li>
              <b>VB-Audio Virtual Cable</b> on this PC (free, from vb-audio.com/Cable). It carries {name}'s voice into the call. During a call {name} makes “CABLE
              Output” your default microphone, then puts your own microphone back.
            </li>
            <li>
              <b>Phone Link calls.</b> Open Phone Link, link your phone, then turn on <i>Calls</i> and pair over Bluetooth when it asks. Calls you take in Phone Link
              use your PC speakers, which is also where you'll hear {name}'s calls.
            </li>
            <li>
              <b>On the phone</b>, update the {name} app, then open {name} → Settings → Permissions and allow <i>Contacts</i>, <i>Phone calls</i>,{" "}
              <i>Call status &amp; hang up</i> and <i>Nearby devices</i> (to find the number, place, watch and end the call, and check its audio goes to this PC).
            </li>
            <li>Before a call, disconnect earbuds or car audio from the phone, so the call's audio goes to this PC and not to them.</li>
          </ol>
        </Group>
      )}
      <p className="group__desc">Normal call charges apply. Let people know {name} may call them for you: some places have rules about calls with an AI voice.</p>
    </>
  );
}
