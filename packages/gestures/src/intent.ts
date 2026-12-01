import type { GestureCommand } from "../../app-contract/src/v1.js";
import { MAX_FRAME_GAP_MS, type GestureObservation, type Posture } from "./landmarks.js";

import { labProfile } from "./lab-profile.js";

export const MAX_ATTEMPT_MS = 30_000;
const PHASE_WINDOW_MS = 3_000;

export type CameraState = "disabled" | "requesting" | "starting" | "ready" | "denied" |
  "unavailable" | "busy" | "suspended" | "error";
export type GestureTarget =
  | { kind: "send"; selectionId: string; deviceId: string }
  | { kind: "receive"; transferId: string };
export type Phase = "acquiring" | "ready" | "grasping" | "held" | "released" | "interrupted";

const instructions: Record<Phase, string> = {
  acquiring: "Show one open hand.",
  ready: "Close your hand into a fist.",
  grasping: "Hold the fist briefly.",
  held: "Open your hand to confirm.",
  released: "Gesture confirmed.",
  interrupted: "Gesture cancelled. Start again or use the button.",
};

const cameraInstructions: Partial<Record<CameraState, string>> = {
  disabled: "Camera is off.",
  requesting: "Waiting for camera permission.",
  starting: "Starting hand recognition.",
  denied: "Camera permission was denied. You can still use the button.",
  unavailable: "Camera is unavailable. You can still use the button.",
  busy: "Camera is busy. You can still use the button.",
  suspended: "Camera is paused. Start again when ready.",
  error: "Camera recognition stopped. You can still use the button.",
};

const interruptionMessages = {
  cancelled: "Gesture cancelled. Start again or use the button.",
  "attempt-timeout": "Gesture attempt timed out. Start again or use the button.",
  "confirmation-timeout": "Gesture confirmation timed out. Start again or use the button.",
  "frame-gap": "Camera frames paused. Start again or use the button.",
  "stale-frame": "Hand recognition fell behind. Start again or use the button.",
  "tracking-lost": "Lost track of your hand. Start again or use the button.",
  "target-changed": "The transfer selection changed. Start again or use the button.",
  "capture-timeout": "The camera stopped responding. Start again or use the button.",
} as const;

export type GestureInterruption = keyof typeof interruptionMessages;

export interface GestureFeedback {
  interruption: GestureInterruption | null;
  camera: CameraState;
  phase: Phase;
  posture: Posture;
  confidence: number | null;
  progress: number;
  message: string;
}

type Dispatch = (command: GestureCommand, target: Readonly<GestureTarget>) => void;

/** One user-started attempt against a frozen selection or incoming offer. */
export class GestureIntent {
  private readonly bound: Readonly<GestureTarget>;
  private camera: CameraState = "disabled";
  private phase: Phase = "acquiring";
  private interruption: GestureInterruption | null = null;
  private posture: Posture = "unusable";
  private confidence: number | null = null;
  private progress = 0;
  private track: number | null = null;
  private last = -Infinity;
  private seen = -Infinity;
  private misses = 0;
  private neutral = 0;
  private adjacent = false;
  private phaseDeadline = Infinity;
  private attemptDeadline = Infinity;
  private dwell: { posture: Posture; last: number; elapsed: number; samples: number } | null = null;

  constructor(private readonly id: string, target: GestureTarget, private readonly dispatch: Dispatch) {
    if (!id || (target.kind === "send" ? !target.selectionId || !target.deviceId : !target.transferId)) {
      throw new Error("Gesture requires a fresh intent and a selected target.");
    }
    this.bound = Object.freeze({ ...target });
  }

  get feedback(): GestureFeedback {
    return {
      camera: this.camera,
      phase: this.phase,
      interruption: this.interruption,
      posture: this.posture,
      confidence: this.confidence,
      progress: this.progress,
      message: this.phase === "released" ? instructions.released :
        this.interruption ? interruptionMessages[this.interruption] :
          cameraInstructions[this.camera] ?? instructions[this.phase],
    };
  }

  setCamera(camera: CameraState, reason: GestureInterruption | null = null): GestureFeedback {
    const wasReady = this.camera === "ready";
    this.camera = camera;
    if (camera !== "ready" && (wasReady || !["requesting", "starting"].includes(camera))) this.cancel(reason);
    return this.feedback;
  }

  updateContext(target: GestureTarget | null): GestureFeedback {
    const bound = this.bound;
    const matches = target?.kind === "send" && bound.kind === "send"
      ? target.deviceId === bound.deviceId && target.selectionId === bound.selectionId
      : target?.kind === "receive" && bound.kind === "receive" && target.transferId === bound.transferId;
    return matches ? this.feedback : this.cancel("target-changed");
  }

  cancel(reason: GestureInterruption | null = "cancelled"): GestureFeedback {
    if (this.active) {
      this.interruption = reason;
      this.phase = "interrupted";
      this.progress = 0;
      this.dispatch({ version: 1, action: "interrupt", intentId: this.id }, this.bound);
    }
    return this.feedback;
  }

  /** Start the absolute clock at explicit activation, including permission and acquisition. */
  begin(now: number): void {
    if (this.attemptDeadline === Infinity && Number.isFinite(now)) this.attemptDeadline = now + MAX_ATTEMPT_MS;
  }

  tick(now: number): GestureFeedback {
    if (!this.active) return this.feedback;
    if (now >= this.attemptDeadline) return this.cancel("attempt-timeout");
    if (this.phase !== "acquiring") {
      if (now - this.last > MAX_FRAME_GAP_MS) return this.cancel("frame-gap");
      if (now >= this.phaseDeadline) return this.cancel("confirmation-timeout");
    }
    return this.feedback;
  }

  observe(observation: GestureObservation, now: number): GestureFeedback {
    if (!this.active || this.camera !== "ready") return this.feedback;
    if (now >= this.attemptDeadline) return this.cancel("attempt-timeout");
    const { captureMs: at, posture, track, confidence } = observation;
    const ordered = Number.isFinite(now) && Number.isFinite(at) && at > this.seen && at <= now + 5;
    if (!ordered) return this.phase === "acquiring" ? this.feedback : this.cancel("stale-frame");
    this.seen = at;
    if (observation.ambiguous) {
      this.dwell = null;
      this.adjacent = false;
      return this.phase === "acquiring" ? this.feedback : this.cancel("tracking-lost");
    }
    const fresh = now - at <= labProfile.maxLatency;
    const usable = fresh && track !== null && posture !== "unusable" &&
      (confidence === null || (Number.isFinite(confidence) && confidence >= 0.6 && confidence <= 1));
    this.posture = usable ? posture : "unusable";
    this.confidence = usable ? confidence : null;
    if (this.phase !== "acquiring" && now >= this.phaseDeadline) return this.cancel("confirmation-timeout");
    if (this.phase !== "acquiring" && now - this.last > MAX_FRAME_GAP_MS) return this.cancel("frame-gap");
    if (!usable) {
      this.adjacent = false;
      if (++this.misses > labProfile.missFrames) {
        if (this.phase !== "acquiring") return this.cancel(fresh ? "tracking-lost" : "stale-frame");
        this.dwell = null;
        this.track = null;
        this.progress = 0;
      }
      return this.feedback;
    }
    this.misses = 0;
    if (this.track !== track || at - this.last > MAX_FRAME_GAP_MS) {
      if (this.phase !== "acquiring") return this.cancel("tracking-lost");
      this.dwell = null;
      this.adjacent = false;
      this.progress = 0;
    }
    this.track = track;
    this.last = at;
    if (now >= this.phaseDeadline) return this.cancel("confirmation-timeout");
    const acquiring = this.phase === "acquiring";
    const held = this.phase === "held";
    const expected = acquiring || held ? "open" : "fist";
    const dwellMs = acquiring ? 200 : held ? labProfile.dropMs : labProfile.grabMs;
    if (posture === "neutral") {
      if (++this.neutral > labProfile.neutralFrames) this.dwell = null;
      this.adjacent = false;
      this.progress = 0;
      return this.feedback;
    }
    this.neutral = 0;
    if (posture !== expected) {
      this.dwell = null;
      this.adjacent = false;
      this.progress = 0;
    } else {
      const dwell = this.dwell ??= { posture, last: at, elapsed: 0, samples: 0 };
      const gap = at - dwell.last;
      if (this.adjacent && gap <= labProfile.maxGoodGap) dwell.elapsed += gap;
      dwell.last = at;
      dwell.samples++;
      this.adjacent = true;
      this.progress = Math.min(dwell.elapsed / dwellMs, dwell.samples / labProfile.minSamples, 1);
    }
    if (acquiring && this.progress === 1) {
      this.phase = "ready";
      this.dwell = null;
      this.adjacent = false;
      this.phaseDeadline = now + PHASE_WINDOW_MS;
      this.progress = 0;
    } else if (held && this.progress === 1) {
      this.phase = "released";
      this.dispatch({ version: 1, action: "release", intentId: this.id }, this.bound);
    } else if (!acquiring && !held) {
      this.phase = posture === "fist" ? "grasping" : "ready";
      if (this.progress === 1) {
        this.phase = "held";
        this.dwell = null;
        this.adjacent = false;
        this.phaseDeadline = now + PHASE_WINDOW_MS;
        this.progress = 0;
        this.dispatch({ version: 1, action: "arm", intentId: this.id }, this.bound);
      }
    }
    return this.feedback;
  }

  private get active(): boolean {
    return this.phase !== "released" && this.phase !== "interrupted";
  }
}
