import Foundation

struct NativeDropRelease {
    let recognitionId: UUID
    let captureMs: Double
}

@MainActor
final class NativeDropRecognizer {
    private enum Phase {
        case acquiring
        case ready
        case grasping
        case held
        case released
        case invalid
    }

    private enum Posture: Equatable {
        case open
        case fist
        case neutral
    }

    private struct Prior {
        let captureMs: Double
        let width: Int
        let height: Int
        let centerX: Double
        let centerY: Double
        let scale: Double
        let track: Int
    }

    private struct Dwell {
        let posture: Posture
        var lastMs: Double
        var elapsedMs: Double
        var samples: Int
    }

    private static let maxAttemptMs = 30_000.0
    private static let phaseWindowMs = 3_000.0
    private static let maxFrameGapMs = 950.0
    private static let maxDwellGapMs = 120.0
    private static let maxMisses = 12
    private static let smoothing = 0.22
    private static let maxFrameAgeMs = 260.0
    private static let minimumConfidence = 0.6

    private let startedAtMs: Double
    private var phase: Phase = .acquiring
    private var phaseDeadlineMs = Double.infinity
    private var lastCaptureMs = -Double.infinity
    private var prior: Prior?
    private var dwell: Dwell?
    private var nextTrack = 0
    private var missed = 0
    private var neutral = 0
    private var adjacent = false
    private var smoothed: [HandLandmark]?

    init(startedAtMs: Double) {
        self.startedAtMs = startedAtMs
    }

    var released: Bool { phase == .released }

    func observe(_ frame: HandFrame, nowMs: Double) -> NativeDropRelease? {
        guard phase != .released, phase != .invalid,
              nowMs.isFinite, frame.captureMs.isFinite,
              nowMs - startedAtMs <= Self.maxAttemptMs,
              nowMs - frame.captureMs >= 0, frame.captureMs > lastCaptureMs,
              nowMs < phaseDeadlineMs else {
            invalidateAfterAcquisition()
            return nil
        }
        lastCaptureMs = frame.captureMs
        if let prior, nowMs - prior.captureMs > Self.maxFrameGapMs {
            invalidateAfterAcquisition()
            if phase == .invalid { return nil }
        }
        if frame.hands.count > 1 {
            invalidateAfterAcquisition()
            return nil
        }
        guard nowMs - frame.captureMs <= Self.maxFrameAgeMs, frame.width > 0, frame.height > 0,
              frame.hands.count == 1, frame.hands[0].count == 21 else {
            miss()
            return nil
        }
        let points = frame.hands[0]
        guard points.allSatisfy({ point in
            point.x.isFinite && point.y.isFinite && point.z.isFinite && point.confidence.isFinite &&
                (0...1).contains(point.x) && (0...1).contains(point.y) &&
                (0...1).contains(point.confidence)
        }), points.map(\.confidence).min() ?? 0 >= Self.minimumConfidence else {
            miss()
            return nil
        }

        let aspect = Double(frame.width) / Double(frame.height)
        let centerX = (points[0].x + points[5].x + points[9].x + points[17].x) / 4
        let centerY = (points[0].y + points[5].y + points[9].y + points[17].y) / 4
        let scale = distance(points[5], points[17], aspect: aspect)
        let palmSize = max(scale, 0.8 * distance(points[0], points[9], aspect: aspect))
        guard (0.035...0.65).contains(palmSize) else { miss(); return nil }
        let continuousTrack: Int
        if let prior,
           prior.width == frame.width, prior.height == frame.height,
           frame.captureMs - prior.captureMs <= Self.maxFrameGapMs,
           hypot(centerX - prior.centerX, (centerY - prior.centerY) / aspect) +
               0.25 * abs(scale - prior.scale) <= 0.14 {
            continuousTrack = prior.track
        } else {
            nextTrack += 1
            continuousTrack = nextTrack
        }
        let continuous = prior?.track == continuousTrack
        if !continuous {
            invalidateAfterAcquisition()
            if phase == .invalid { return nil }
        }
        prior = Prior(captureMs: frame.captureMs, width: frame.width, height: frame.height,
                      centerX: centerX, centerY: centerY, scale: scale, track: continuousTrack)
        missed = 0
        let blended = smoothed.map { old in
            zip(points, old).map { p, q in
                HandLandmark(x: p.x + (q.x - p.x) * Self.smoothing,
                             y: p.y + (q.y - p.y) * Self.smoothing, confidence: p.confidence)
            }
        } ?? points
        smoothed = blended

        let posture = self.posture(blended, aspect: aspect)
        let expected: Posture = phase == .acquiring || phase == .held ? .open : .fist
        if posture == .neutral {
            neutral += 1
            if neutral > 1 { dwell = nil }
            adjacent = false
            return nil
        }
        neutral = 0
        guard posture == expected else {
            dwell = nil
            adjacent = false
            return nil
        }
        var candidate = dwell ?? Dwell(posture: posture, lastMs: frame.captureMs, elapsedMs: 0, samples: 0)
        let gap = frame.captureMs - candidate.lastMs
        if adjacent && gap <= Self.maxDwellGapMs { candidate.elapsedMs += gap }
        candidate.lastMs = frame.captureMs
        candidate.samples += 1
        dwell = candidate
        adjacent = true
        let dwellMs = phase == .acquiring ? 200.0 : 130.0
        let progress = min(candidate.elapsedMs / dwellMs, Double(candidate.samples) / 3, 1)
        if phase == .acquiring, progress == 1 {
            dwell = nil
            adjacent = false
            phase = .ready
            phaseDeadlineMs = nowMs + Self.phaseWindowMs
        } else if phase == .held, progress == 1 {
            phase = .released
            return NativeDropRelease(recognitionId: UUID(), captureMs: frame.captureMs)
        } else if phase != .acquiring, phase != .held {
            phase = posture == .fist ? .grasping : .ready
            if progress == 1 {
                phase = .held
                dwell = nil
                adjacent = false
                phaseDeadlineMs = nowMs + Self.phaseWindowMs
            }
        }
        return nil
    }

    private func miss() {
        missed += 1
        adjacent = false
        if missed > Self.maxMisses { invalidateAfterAcquisition() }
    }

    private func invalidateAfterAcquisition() {
        if phase != .acquiring { phase = .invalid }
        dwell = nil
        prior = nil
        smoothed = nil
        missed = 0
        neutral = 0
        adjacent = false
    }

    private func posture(_ points: [HandLandmark], aspect: Double) -> Posture {
        let palm = max(distance(points[5], points[17], aspect: aspect),
                       0.8 * distance(points[0], points[9], aspect: aspect))
        guard palm >= 0.035, palm <= 0.65 else { return .neutral }
        var extended = 0
        var curled = 0
        for base in [5, 9, 13, 17] {
            let length = distance(points[base], points[base + 1], aspect: aspect) +
                distance(points[base + 1], points[base + 2], aspect: aspect) +
                distance(points[base + 2], points[base + 3], aspect: aspect)
            let tipDistance = distance(points[base], points[base + 3], aspect: aspect)
            let straightness = length > palm * 0.35 ? tipDistance / length : -1
            let reach = tipDistance / palm
            if straightness >= 0.83, reach >= 0.48 { extended += 1 }
            if straightness >= 0, straightness <= 0.72, reach <= 0.72 { curled += 1 }
        }
        if extended >= 3, curled == 0,
           distance(points[4], points[8], aspect: aspect) >= palm * 0.48 {
            return .open
        }
        if curled >= 3, extended == 0 { return .fist }
        return .neutral
    }

    private func distance(_ first: HandLandmark, _ second: HandLandmark, aspect: Double) -> Double {
        let x = first.x - second.x
        let y = (first.y - second.y) / aspect
        let z = first.z - second.z
        return sqrt(x * x + y * y + z * z)
    }
}
