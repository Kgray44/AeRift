# Approved Gesture Lab profile in AeRift

Reference: Gesture Lab v2, revision `c807eed83fdbaaa903d6d180890e89e0a457bcdd`.
Profile: Forgiving Tracking / Default Gestures (owner-approved Dec. 1, 2026).
The app must see a stable open hand on the same geometric track before an
intent can Grab. An already-closed fist entering the capture cannot arm.
An opening only confirms Drop after a valid Grab. A miss is not a pose;
it adds neither matching frames nor elapsed pose dwell.

| Setting | Value / behavior |
| --- | --- |
| MediaPipe detection / presence / tracking | 0.43 / 0.45 / 0.45 |
| Web, Android and iOS capture spacing (minimum) | 64 ms |
| Web, Android and iOS result freshness limit | 260 ms |
| Missing/invalid processed result budget | 12 consecutive results, capped independently by 950 ms since the last usable observation |
| Open/fist thresholds | Existing 3-of-4 geometry and opposite-pose veto; lab thresholds in `lab-profile.ts` |
| Grab and Drop | 3 matching usable results and 130 ms dwell each; gap counted only if adjacent and at most 120 ms |
| Smoothing / neutral tolerance | 0.22 / one neutral observation, neither idle nor invalid time counts |
| Ready-to-Grab | Existing 200 ms stable open-arm dwell; no fist-first activation |

These are recognizer settings, not transfer authority. Keep the actual
camera/foreground/lock lifecycle, explicit recipient consent, bound
selection, attempt deadlines and fresh local source admission. Two hands,
a tracking discontinuity, a source/target change or permission revocation
cannot reuse an armed gesture. This is palm continuity, not biometric
identity. A timed-out capture does not emit Drop.

- Current desktop renderer and Android use the same pinned Hand Landmarker
  model bundle as the lab. Existing Windows native Explorer owner also
  uses the pinned model and the three confidence values. Windows native
  capture budgets and the 150 ms source permit freshness stay stricter
  than the lab because they are part of the native transfer boundary.
- iOS uses Apple Vision for landmark production and retains its existing
  per-joint confidence admission. The shared foreground and native Nearby
  drop recognizers apply the compatible timing and geometry. Apple Vision
  does not expose MediaPipe's model thresholds or depth coordinate here.
  An exact detector migration additionally requires a verified iOS
  framework and fixture/device qualification; see
  [Google's iOS SwiftPM setup guide](https://developers.google.com/edge/mediapipe/solutions/setup_ios).

Qualify separately: shared gesture package tests; Windows-native tests
using the app's camera-owner feature; Android JVM capture-clock check and
APK/device; iOS simulator compile and physical camera. Do not infer physical
camera parity from synthetic landmarks or generated transfer inputs.

Branch qualification boundary: this test-only branch isolates the recipe, foreground camera logic and Windows recognizer from the prior GT-5 transfer plumbing. It typechecks the candidate Swift native receiver recognizer separately; this branch does not register that GT-5 receiver, change transfer authority or deploy an app. The workflow checks unsigned outputs on hosted runners and does not upload packages.
