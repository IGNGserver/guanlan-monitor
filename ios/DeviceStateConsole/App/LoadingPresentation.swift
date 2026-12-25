import SwiftUI

enum LoadingPresentation {
    static let delay: Duration = .milliseconds(200)

    static func remaining(since start: ContinuousClock.Instant, at now: ContinuousClock.Instant) -> Duration {
        max(.zero, delay - start.duration(to: now))
    }

    static func chartHeight(compact: Bool, accessibility: Bool) -> CGFloat {
        accessibility ? 268 : (compact ? 168 : 224)
    }
}

/// The slot never changes size. Removing it cancels its timer, even when a
/// different query immediately takes its place.
struct ProgressSlot: View {
    let busy: Bool
    var started: ContinuousClock.Instant?
    private struct Timing: Equatable {
        let busy: Bool
        let started: ContinuousClock.Instant?
    }
    @State private var shown: Timing?

    var body: some View {
        let timing = Timing(busy: busy, started: started)
        ZStack {
            if busy && shown == timing {
                ProgressView().controlSize(.small)
            }
        }
        .frame(width: 22, height: 22)
        .accessibilityHidden(true)
        .task(id: timing) {
            shown = nil
            guard busy else { return }
            let now = ContinuousClock.now
            let remaining = LoadingPresentation.remaining(since: started ?? now, at: now)
            if remaining > .zero {
                do { try await Task.sleep(for: remaining) } catch { return }
            }
            if !Task.isCancelled { shown = timing }
        }
    }
}

/// Wake the button once at Retry-After, without ticking the whole view.
private struct RetryCooldown: ViewModifier {
    let deadline: Date?
    @State private var elapsed: Date?

    func body(content: Content) -> some View {
        content
            .disabled(deadline != elapsed && (deadline ?? .distantPast) > .now)
            .task(id: deadline) {
                guard let deadline, deadline > .now else { return }
                do { try await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow))) } catch { return }
                if !Task.isCancelled { elapsed = deadline }
            }
    }
}

extension View {
    func retryCooldown(_ deadline: Date?) -> some View {
        modifier(RetryCooldown(deadline: deadline))
    }
}

struct LoadingRow: View {
    let title: String
    var busy = true
    var started: ContinuousClock.Instant?
    var chart = false
    var compact = false
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        HStack(spacing: 8) {
            ProgressSlot(busy: busy, started: started)
            Text(title)
            Color.clear.frame(width: 22, height: 22)
        }
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity, minHeight: chart
               ? LoadingPresentation.chartHeight(compact: compact, accessibility: type.isAccessibilitySize) : 44)
        .accessibilityElement(children: .combine)
    }
}

struct InventoryPlaceholder: View {
    let busy: Bool
    var body: some View {
        VStack(spacing: 14) {
            ForEach(0..<3, id: \.self) { _ in
                HStack(spacing: 12) {
                    Circle().frame(width: 22, height: 22)
                    VStack(alignment: .leading, spacing: 7) {
                        Capsule().frame(width: 125, height: 12)
                        Capsule().frame(maxWidth: 215, maxHeight: 9)
                    }
                    Spacer()
                }
                .frame(height: 48)
            }
        }
        .foregroundStyle(.quaternary)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
        .overlay { LoadingRow(title: String(localized: "Loading devices"), busy: busy)
                .padding(.horizontal).background(BrandColors.group, in: Capsule()) }
    }
}
