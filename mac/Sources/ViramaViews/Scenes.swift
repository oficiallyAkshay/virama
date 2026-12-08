import SwiftUI
import AppKit

// The setup story, drawn from three parts only: hex cells (test runs), the octagon (Virama) and one meter
// (the Mac). Each scene is a pure function of time, ported from the timelines in mac/design/index.html.

/// The two curves of the design's one family.
enum Curve {
    case out    // anything that enters or leaves
    case move   // anything that moves on screen

    func value(_ t: Double) -> Double {
        let p: (Double, Double, Double, Double) = self == .out ? (0.23, 1, 0.32, 1) : (0.77, 0, 0.175, 1)
        func bez(_ a: Double, _ b: Double, _ s: Double) -> Double {
            return 3 * a * s * (1 - s) * (1 - s) + 3 * b * s * s * (1 - s) + s * s * s
        }
        var lo = 0.0, hi = 1.0
        for _ in 0..<24 {
            let mid = (lo + hi) / 2
            if bez(p.0, p.2, mid) < t { lo = mid } else { hi = mid }
        }
        return bez(p.1, p.3, (lo + hi) / 2)
    }
}

/// One animated number: a start value, then steps (to, at, duration, curve) in time order.
struct Track {
    var from: Double
    var steps: [(to: Double, at: Double, dur: Double, curve: Curve)] = []

    init(_ from: Double) { self.from = from }

    func to(_ value: Double, at: Double, _ dur: Double, _ curve: Curve = .out) -> Track {
        var t = self
        t.steps.append((value, at, dur, curve))
        return t
    }

    func callAsFunction(_ time: Double) -> Double {
        var v = from
        for s in steps.sorted(by: { $0.at < $1.at }) {
            if time <= s.at { break }
            if time >= s.at + s.dur { v = s.to } else { return v + (s.to - v) * s.curve.value((time - s.at) / s.dur) }
        }
        return v
    }
}

public enum SetupScene: String, CaseIterable, Sendable {
    case welcome, helpers, trashPanda, fileWatcher, updates, counts, ready, node

    /// Seconds before the story starts again.
    public var length: Double {
        switch self {
        case .helpers: return 8
        case .ready: return 12
        case .node: return 5
        default: return 7
        }
    }

    /// The three stills the design shows under each page.
    public var stills: [Double] {
        switch self {
        case .welcome: return [1.5, 3.2, 5.0]
        case .helpers: return [1.0, 2.2, 4.6]
        case .trashPanda, .updates: return [0.8, 2.6, 4.6]
        case .fileWatcher: return [1.2, 2.6, 4.4]
        case .counts: return [0.4, 1.6, 4.0]
        case .ready: return [4.0, 7.0, 10.0]
        case .node: return [0.5, 1.6, 3.0]
        }
    }
}

/// The helper logos, injected.
public struct SetupArt {
    public var claude: Image?
    public var cursor: Image?
    public var logo: Image?
    public init(claude: Image? = nil, cursor: Image? = nil, logo: Image? = nil) {
        self.claude = claude
        self.cursor = cursor
        self.logo = logo
    }
}

/// The stage, 560 by 210. `time` nil plays the story; it keeps playing under Reduce Motion, because it is the
/// explanation.
public struct SceneStage: View {
    let scene: SetupScene
    let art: SetupArt
    let time: Double?
    @State private var started = Date()

    public init(scene: SetupScene, art: SetupArt, time: Double? = nil) {
        self.scene = scene
        self.art = art
        self.time = time
    }

    public var body: some View {
        Group {
            if let time {
                canvas(time)
            } else {
                TimelineView(.animation) { context in
                    canvas(context.date.timeIntervalSince(started).truncatingRemainder(dividingBy: scene.length))
                }
            }
        }
        .frame(width: 560, height: 210)
        .background(ZStack {
            Color.white.opacity(0.42)
            ShellTexture(fade: false).opacity(0.05)
        })
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .onChange(of: scene) { started = Date() }
        .accessibilityHidden(true)
    }

    private func canvas(_ t: Double) -> some View {
        Canvas { ctx, _ in
            var d = Draw(ctx: ctx)
            switch scene {
            case .welcome: d.welcome(t)
            case .helpers: d.helpers(t, art)
            case .trashPanda: d.trashPanda(t)
            case .fileWatcher: d.fileWatcher(t)
            case .updates: d.updates(t)
            case .counts: d.counts(t)
            case .ready: d.ready(t)
            case .node: d.node(t)
            }
        }
    }
}

private struct Draw {
    var ctx: GraphicsContext

    func text(_ s: String, _ x: Double, _ y: Double, size: Double = 12, weight: Font.Weight = .semibold,
              color: Color = Palette.ink2, anchor: UnitPoint = .leading, opacity: Double = 1, design: Font.Design = .default) {
        var c = ctx
        c.opacity = opacity
        // y is the design's baseline; a line's middle sits about a third of its size above it.
        c.draw(Text(s).font(.system(size: size, weight: weight, design: design)).monospacedDigit().foregroundColor(color),
               at: CGPoint(x: x, y: y - size * 0.34), anchor: anchor)
    }

    func box(_ x: Double, _ y: Double, _ w: Double, _ h: Double, _ r: Double, _ color: Color, opacity: Double = 1, stroke: Double = 0) {
        var c = ctx
        c.opacity = opacity
        let path = Path(roundedRect: CGRect(x: x, y: y, width: max(0, w), height: h), cornerRadius: r)
        c.fill(path, with: .color(color))
        if stroke > 0 { c.stroke(path, with: .color(.black.opacity(stroke)), lineWidth: 1) }
    }

    func hex(_ x: Double, _ y: Double, _ tone: Color, radius: Double = 9, opacity: Double = 1) {
        var c = ctx
        c.opacity = opacity
        let w = radius * 2 * 7.8 / 9
        c.fill(Hexagon().path(in: CGRect(x: x - w / 2, y: y - radius, width: w, height: radius * 2)), with: .color(tone))
    }

    func octagon(_ x: Double, _ y: Double, _ r: Double, _ color: Color, opacity: Double = 1) {
        guard opacity > 0 else { return }
        var c = ctx
        c.opacity = opacity
        let at = CGPoint(x: x, y: y)
        c.fill(Path(octagonAt: at, radius: r), with: .color(color))
        c.stroke(Path(octagonAt: at, radius: r * 0.58), with: .color(.white.opacity(0.9)), lineWidth: 1.6)
    }

    func glyph(_ x: Double, _ y: Double, _ size: Double, _ color: Color, opacity: Double = 1) {
        var c = ctx
        c.opacity = opacity
        c.fill(Glyph().path(in: CGRect(x: x, y: y, width: size, height: size)), with: .color(color), style: FillStyle(eoFill: true))
    }

    func meter(_ x: Double, _ y: Double, _ w: Double, _ label: String, _ value: String, fill: Double, color: Color) {
        text(label, x, y - 14)
        text(value, x + w, y - 13, size: 15, color: Palette.ink, anchor: .trailing)
        box(x, y, w, 10, 5, .black, opacity: 0.08)
        box(x, y, w * fill, 10, 5, color)
    }

    func mix(_ a: Color, _ b: Color, _ f: Double) -> Color {
        let x = NSColor(a).usingColorSpace(.sRGB) ?? .black, y = NSColor(b).usingColorSpace(.sRGB) ?? .black
        return Color(nsColor: x.blended(withFraction: f, of: y) ?? x)
    }

    // Runs pour in and the Mac redlines; Virama steps in, the rest wait their turn, the Mac calms.
    mutating func welcome(_ t: Double) {
        let fill = Track(0.2).to(1, at: 0.8, 1.4, .move).to(0.6, at: 3.1, 0.9, .move).to(0.2, at: 6.3, 0.6, .move)
        let num = Track(20).to(100, at: 0.8, 1.4, .move).to(60, at: 3.1, 0.9, .move).to(20, at: 6.3, 0.6, .move)
        let red = Track(0).to(1, at: 1.7, 0.4).to(0, at: 3.1, 0.9, .move)
        meter(250, 112, 250, "Your Mac", "\(Int(num(t).rounded()))%", fill: fill(t), color: mix(Palette.dark, Palette.stop, red(t)))
        for (i, at) in [0.2, 0.45, 0.65, 0.8, 0.92].enumerated() {
            let x = Track(0).to(190, at: at + 0.1, 0.75, .move)
            let o = Track(0).to(1, at: at, 0.35).to(0, at: at + 0.72, 0.25)
            hex(60 + x(t), 117, Palette.tone(i), opacity: o(t))
        }
        let spot = [126.0, 108, 90]
        for (i, at) in [2.5, 2.62, 2.72].enumerated() {
            var x = Track(0).to(spot[i], at: at + 0.1, 0.7, .move)
            let go = 4.1 + 0.7 * Double(i)
            // Each run ahead leaves; this one moves up a place, then through the lifted gate.
            for j in 0..<i { x = x.to(spot[i - j - 1], at: 4.1 + 0.7 * Double(j) + 0.25, 0.45, .move) }
            x = x.to(190, at: go + 0.1, 0.6, .move)
            let o = Track(0).to(1, at: at, 0.35).to(0, at: go + 0.6, 0.25)
            hex(60 + x(t), 117, Palette.tone(i + 1), opacity: o(t))
        }
        var lift = Track(0)
        for at in [4.1, 4.8, 5.5] { lift = lift.to(-26, at: at, 0.3, .move).to(0, at: at + 0.5, 0.3, .move) }
        let shown = Track(0).to(1, at: 2.3, 0.45).to(0, at: 6.3, 0.3)
        let calm = Track(0).to(1, at: 3.3, 0.4)
        octagon(212, 117 + lift(t), 15, mix(Palette.stop, Palette.dark, calm(t)), opacity: shown(t))
    }

    // The helper keeps working; only its test run waits at the octagon.
    mutating func helpers(_ t: Double, _ art: SetupArt) {
        let second = Track(0).to(1, at: 3.85, 0.35).to(0, at: 7.65, 0.35)(t)
        box(70, 77, 64, 64, 16, .white, opacity: 0.9, stroke: 0.07)
        let mark = CGRect(x: 86, y: 93, width: 32, height: 32)
        for (image, opacity) in [(art.claude, 1 - second), (art.cursor, second)] {
            if let image {
                var c = ctx
                c.opacity = opacity
                c.draw(image, in: mark)
            }
        }
        text("Claude Code", 102, 166, color: Palette.ink, anchor: .center, opacity: 1 - second)
        text("Cursor", 102, 166, color: Palette.ink, anchor: .center, opacity: second)
        var rail = Path()
        rail.move(to: CGPoint(x: 150, y: 109))
        rail.addLine(to: CGPoint(x: 470, y: 109))
        ctx.stroke(rail, with: .color(.black.opacity(0.08)), style: StrokeStyle(lineWidth: 2, lineCap: .round, dash: [2, 6]))
        var lift = Track(0)
        for (half, h) in [0.0, 4].enumerated() {
            lift = lift.to(-26, at: h + 2.3, 0.3, .move).to(0, at: h + 3.55, 0.3, .move)
            let first = Track(0).to(202, at: h + 0.55, 0.9, .move).to(368, at: h + 2.4, 0.7, .move)
            let next = Track(0).to(184, at: h + 1.25, 0.9, .move).to(202, at: h + 2.55, 0.45, .move).to(368, at: h + 2.95, 0.7, .move)
            hex(102 + first(t), 109, Palette.tone(half * 2), opacity: Track(0).to(1, at: h + 0.4, 0.35).to(0, at: h + 3.0, 0.25)(t))
            hex(102 + next(t), 109, Palette.tone(half * 2 + 1), opacity: Track(0).to(1, at: h + 1.1, 0.35).to(0, at: h + 3.55, 0.25)(t))
        }
        octagon(330, 109 + lift(t), 15, Palette.dark)
        text("Mac", 470, 113)
    }

    // Memory runs short; Trash Panda lifts the old copies out of the bar.
    mutating func trashPanda(_ t: Double) {
        let num = Track(92).to(60, at: 1.5, 0.9, .move).to(92, at: 5.6, 0.6, .move)
        meter(150, 112, 300, "Memory", "\(Int(num(t).rounded()))%", fill: 0.6, color: Palette.dark)
        // The right-most copy leaves first.
        for (order, i) in [2, 1, 0].enumerated() {
            let at = [1.5, 1.66, 1.78][order]
            let back = 5.6 + 0.08 * Double(order)
            let y = Track(0).to(-16, at: at, 0.55).to(0, at: back, 0.5)
            let o = Track(1).to(0, at: at, 0.55).to(1, at: back, 0.5)
            box(330 + Double(i) * 36, 112 + y(t), i == 2 ? 26 : 34, 10, i == 2 ? 5 : 1.5, Palette.stop, opacity: [0.95, 0.8, 0.65][i] * o(t))
        }
        let shown = Track(0).to(1, at: 0.9, 0.5).to(0, at: 3.2, 0.35)
        raccoon(474, 96 + Track(8).to(0, at: 0.9, 0.5)(t), opacity: shown(t))
        text("Old copies", 390, 148, size: 11.5, weight: .regular, color: Palette.ink3, anchor: .center,
             opacity: Track(1).to(0, at: 1.5, 0.3).to(1, at: 5.8, 0.4)(t))
    }

    func raccoon(_ x: Double, _ y: Double, opacity: Double) {
        var c = ctx
        c.opacity = opacity
        func p(_ a: Double, _ b: Double) -> CGPoint { CGPoint(x: x + a / 18 * 40, y: y + b / 16 * 36) }
        var head = Path()
        head.move(to: p(2.2, 6.2))
        head.addLine(to: p(1.6, 1.2))
        head.addLine(to: p(5.6, 3.6))
        head.addQuadCurve(to: p(12.4, 3.6), control: p(9, 2.4))
        head.addLine(to: p(16.4, 1.2))
        head.addLine(to: p(15.8, 6.2))
        head.addQuadCurve(to: p(16.6, 10), control: p(17, 8))
        head.addQuadCurve(to: p(9, 14.6), control: p(15.6, 14.6))
        head.addQuadCurve(to: p(1.4, 10), control: p(2.4, 14.6))
        head.addQuadCurve(to: p(2.2, 6.2), control: p(1, 8))
        c.fill(head, with: .color(Palette.ink))
        var mask = Path()
        mask.move(to: p(3, 8.6))
        mask.addQuadCurve(to: p(8, 8.4), control: p(5.6, 6.8))
        mask.addQuadCurve(to: p(10, 8.4), control: p(9, 9))
        mask.addQuadCurve(to: p(15, 8.6), control: p(12.4, 6.8))
        mask.addQuadCurve(to: p(12, 10.8), control: p(14, 11))
        mask.addQuadCurve(to: p(9, 10), control: p(10.2, 10.6))
        mask.addQuadCurve(to: p(6, 10.8), control: p(7.8, 10.6))
        mask.addQuadCurve(to: p(3, 8.6), control: p(4, 11))
        c.fill(mask, with: .color(.white))
        for cx in [6.0, 12] {
            c.fill(Path(ellipseIn: CGRect(x: p(cx - 1, 8).x, y: p(cx, 8).y, width: 4.4, height: 4.5)), with: .color(Palette.ink))
        }
    }

    // The file watcher fills its ring to the mark; Virama restarts it small.
    mutating func fileWatcher(_ t: Double) {
        let length = Track(0.18).to(0.8, at: 0.3, 2.6, .move).to(0.06, at: 3.4, 1.0, .move).to(0.18, at: 6.3, 0.6, .move)
        let num = Track(110).to(500, at: 0.3, 2.6, .move).to(40, at: 3.4, 1.0, .move).to(110, at: 6.3, 0.6, .move)
        let red = Track(0).to(1, at: 2.85, 0.25).to(0, at: 3.6, 0.4)
        let color = mix(Palette.dark, Palette.stop, red(t))
        let center = CGPoint(x: 280, y: 105)
        ctx.stroke(Path(ellipseIn: CGRect(x: 214, y: 39, width: 132, height: 132)), with: .color(.black.opacity(0.08)), lineWidth: 10)
        var arc = Path()
        arc.addArc(center: center, radius: 66, startAngle: .degrees(-90), endAngle: .degrees(-90 + 360 * length(t)), clockwise: false)
        ctx.stroke(arc, with: .color(color), style: StrokeStyle(lineWidth: 10, lineCap: .round))
        let a = Double.pi * 2 * 0.8 - Double.pi / 2
        octagon(280 + 66 * cos(a), 105 + 66 * sin(a), 11, color)
        text("File watcher", 280, 92, size: 11.5, anchor: .center)
        text("\(Int(num(t).rounded())) MB", 280, 116, size: 20, color: Palette.ink, anchor: .center)
        text("Restarted", 280, 134, size: 11.5, weight: .regular, color: Palette.ink3, anchor: .center,
             opacity: Track(0).to(1, at: 4.3, 0.4).to(0, at: 6.1, 0.3)(t))
    }

    // A new version waits while the Mac is busy, then takes the old one's place.
    mutating func updates(_ t: Double) {
        let fill = Track(0.96).to(0.42, at: 1.6, 1.0, .move).to(0.96, at: 6.3, 0.5, .move)
        let num = Track(96).to(42, at: 1.6, 1.0, .move).to(96, at: 6.3, 0.5, .move)
        let calm = Track(0).to(1, at: 1.6, 1.0, .move).to(0, at: 6.3, 0.5, .move)
        meter(150, 92, 300, "Your Mac", "\(Int(num(t).rounded()))%", fill: fill(t), color: mix(Palette.stop, Palette.dark, calm(t)))
        text("Virama", 150, 160)
        let oldY = Track(0).to(-10, at: 2.75, 0.4).to(0, at: 6.4, 0.4)(t)
        let oldO = Track(1).to(0, at: 2.75, 0.4).to(1, at: 6.4, 0.4)(t)
        box(206, 146 + oldY, 48, 22, 11, Palette.dark, opacity: oldO)
        text("1.4", 230, 161 + oldY, color: .white, anchor: .center, opacity: oldO)
        let newX = Track(0).to(-196, at: 2.7, 0.8, .move).to(0, at: 6.32, 0.01)(t)
        let newO = Track(1).to(0, at: 6.0, 0.3).to(1, at: 6.4, 0.4)(t)
        box(402 + newX, 146, 48, 22, 11, Palette.olive, opacity: newO)
        text("1.5", 426 + newX, 161, color: .white, anchor: .center, opacity: newO)
        let gate = Track(1).to(0, at: 2.4, 0.3).to(1, at: 6.4, 0.4)
        octagon(380, 157, 11, mix(Palette.stop, Palette.dark, calm(t)), opacity: gate(t))
    }

    // Counts leave the Mac; the name stays.
    mutating func counts(_ t: Double) {
        text("On your Mac", 70, 62)
        for (i, item) in [("12", "test runs held"), ("8", "busy minutes")].enumerated() {
            let y = 78 + Double(i) * 34
            box(70, y, 34, 22, 11, Palette.olive)
            text(item.0, 87, y + 15, color: .white, anchor: .center)
            text(item.1, 114, y + 15, size: 12.5, weight: .regular, color: Palette.ink)
            let at = i == 0 ? 0.5 : 0.64
            let x = Track(0).to(383, at: at + 0.02, 1.0, .move)(t)
            let dy = Track(0).to(i == 0 ? 17 : -17, at: at + 0.02, 1.0, .move)(t)
            let o = Track(0).to(1, at: at, 0.01).to(0, at: at + 0.95, 0.3)(t)
            box(70 + x, y + dy, 34, 22, 11, Palette.olive, opacity: o)
            text(item.0, 87 + x, y + 15 + dy, color: .white, anchor: .center, opacity: o)
        }
        box(70, 146, 86, 22, 6, .white, stroke: 0.12)
        text("my-app", 113, 161, size: 11.5, weight: .regular, color: Palette.ink, anchor: .center, design: .monospaced)
        text("folder name", 166, 161, size: 12.5, weight: .regular, color: Palette.ink)
        text("Stays here", 268, 161, size: 11.5, weight: .regular, color: Palette.ink3, opacity: Track(0).to(1, at: 1.9, 0.4).to(0, at: 6.2, 0.3)(t))
        text("Virama team", 420, 62)
        box(420, 74, 100, 64, 14, .white, opacity: 0.85, stroke: 0.07)
        text("12 \u{B7} 8", 470, 111, color: Palette.ink, anchor: .center, opacity: Track(0).to(1, at: 1.5, 0.4).to(0, at: 6.2, 0.3)(t))
    }

    // The menu bar icon, in the four states a person will see.
    mutating func ready(_ t: Double) {
        box(40, 58, 480, 46, 12, .white, opacity: 0.88, stroke: 0.07)
        text("Finder", 64, 86, size: 14, weight: .bold, color: Palette.ink)
        text("File", 124, 86, size: 14, weight: .regular, color: Palette.ink)
        text("Edit", 162, 86, size: 14, weight: .regular, color: Palette.ink)
        text("6:20 PM", 498, 86, size: 14, weight: .regular, color: Palette.ink, anchor: .trailing)
        func shown(_ i: Int) -> Double {
            if i == 0 { return Track(1).to(0, at: 3, 0.3).to(1, at: 11.65, 0.35)(t) }
            let out = i == 3 ? 11.65 : Double(i + 1) * 3
            return Track(0).to(1, at: Double(i) * 3 + 0.05, 0.35).to(0, at: out, 0.3)(t)
        }
        glyph(396, 70, 22, Palette.ink, opacity: shown(0))
        glyph(352, 70, 22, Palette.ink, opacity: shown(1))
        for i in 0..<3 { hex(384 + Double(i) * 13, 81, Palette.ink, radius: 6.1, opacity: shown(1)) }
        box(300, 68, 122, 26, 8, Color(white: 0.07), opacity: shown(2))
        glyph(308, 72, 18, .white, opacity: shown(2))
        text("CPU 98%", 332, 86, size: 13.5, weight: .bold, color: .white, opacity: shown(2))
        glyph(396, 70, 22, Palette.ink, opacity: shown(3))
        for (i, say) in ["Calm", "3 test runs waiting", "Busy: Virama steps in", "Calm again"].enumerated() {
            text(say, 280, 146, size: 13, weight: .regular, anchor: .center, opacity: shown(i))
        }
    }

    // The one missing piece.
    mutating func node(_ t: Double) {
        let engine = Track(0.3).to(1, at: 1.4, 0.5).to(0.3, at: 4.3, 0.4)(t)
        glyph(184, 87, 36, Palette.ink, opacity: engine)
        text("Virama", 230, 111, size: 15, color: Palette.ink, opacity: engine)
        let slot = Hexagon().path(in: CGRect(x: 364, y: 75, width: 52, height: 60))
        ctx.stroke(slot, with: .color(Palette.dark.opacity(0.3)), style: StrokeStyle(lineWidth: 1.5, dash: [4, 5]))
        let x = Track(60).to(0, at: 0.4, 0.9, .move)(t)
        let y = Track(-40).to(0, at: 0.4, 0.9, .move)(t)
        let o = Track(0).to(1, at: 0.4, 0.35).to(0, at: 4.3, 0.3)(t)
        hex(390 + x, 105 + y, Palette.olive, radius: 27, opacity: o)
        text("Node.js", 390 + x, 109 + y, size: 11, weight: .bold, color: .white, anchor: .center, opacity: o)
    }
}
