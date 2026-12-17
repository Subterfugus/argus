import assert from "node:assert/strict";
import test from "node:test";
import { availableMics, builtInMic, isCallCable, micDb, micTestResult, suggestedMic } from "../src/lib/microphone.ts";

const device = (name, isDefault = false) => ({ name, isDefault });

test("recognizes virtual call routes without confusing physical input names", () => {
  for (const name of ["CABLE Output", "CABLE-A Output (VB-Audio Cable A)", "Hi-Fi Cable Output", "Mic (VB-Audio Virtual Cable)"]) {
    assert.equal(isCallCable(name), true, name);
  }
  for (const name of [null, undefined, "Cable Modem Speaker", "Microphone Array (Realtek Audio)"]) {
    assert.equal(isCallCable(name), false);
  }
});

test("the quick fix excludes loopbacks, virtual endpoints and the saved choice", () => {
  const inputs = [
    device("CABLE Output", true), device("Stereo Mix"), device("What U Hear"),
    device("Wave Out Mix"), device("Loopback"), device("Virtual Camera Mic"), device("USB mic"),
  ];
  assert.equal(suggestedMic(availableMics(inputs, "USB mic")), undefined);
  const array = device("Microphone Array (Realtek Audio)");
  const headset = device("Headset", true);
  assert.equal(suggestedMic(availableMics([...inputs, array], "")), array);
  assert.equal(suggestedMic(availableMics([...inputs, array, headset], "")), headset);
  assert.equal(builtInMic(array.name), true);
  assert.equal(builtInMic("USB microphone"), false);
});

test("meter matches the native range and the test requires sustained levels", () => {
  assert.deepEqual([0, 0.5, 1].map(micDb), [-60, -33, -6]);
  assert.equal(micTestResult([]), "Level unavailable");
  assert.equal(micTestResult(Array(20).fill(0)), "No signal");
  assert.equal(micTestResult([1, ...Array(20).fill(0.05)]), "Low signal");
  assert.equal(micTestResult([...Array(20).fill(0), ...Array(5).fill(0.5)]), "Signal detected");
});
