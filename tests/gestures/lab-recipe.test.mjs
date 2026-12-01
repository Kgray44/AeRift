import assert from "node:assert/strict";
import { test } from "node:test";
import { GestureIntent } from "../../dist/gestures/packages/gestures/src/intent.js";
const run = () => {
  const events = [];
  const intent = new GestureIntent("fixture", {kind:"send", selectionId:"x", deviceId:"y"}, c => events.push(c.action));
  intent.setCamera("ready");
  const frame = (captureMs, posture, track = posture === "unusable" ? null : 1) =>
    intent.observe({captureMs, posture, track, confidence:null}, captureMs + 1);
  return {intent, frame, events};
};
test("the same hand has to open first; 12 misses preserve its hold but cannot release it", () => {
  const {frame, events, intent} = run();
  for (const t of [0,65,130]) frame(t,"fist");
  assert.deepEqual(events, []);
  for (const t of [200,270,340,410]) frame(t,"open");
  for (const t of [455,520,585]) frame(t,"fist");
  assert.deepEqual(events, ["arm"]);
  for (let i=1;i<=12;i++) frame(585+i*64,"unusable");
  assert.equal(intent.feedback.phase,"held");
  for (const t of [1420,1485]) frame(t,"open");
  assert.deepEqual(events, ["arm"]);
  frame(1550,"open");
  assert.deepEqual(events, ["arm","release"]);
});
test("the wall-clock loss cap interrupts without a synthetic Drop", () => {
  const {frame, intent, events} = run();
  for (const t of [0,70,140,210]) frame(t,"open");
  for (const t of [280,350,420]) frame(t,"fist");
  assert.equal(intent.tick(1371).phase,"interrupted");
  assert.deepEqual(events, ["arm","interrupt"]);
});
