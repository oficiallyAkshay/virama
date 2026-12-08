import SwiftUI

// The visual language of mac/design: the stop sign is the only red, shell cells are three earth tones.

public enum Palette {
    public static let stop = Color(hex: 0xC8322A)
    public static let amber = Color(hex: 0xB5762A)
    public static let olive = Color(hex: 0x6D6A2F)
    public static let bark = Color(hex: 0x4B3423)
    public static let ink = Color(hex: 0x1F1F1F)
    public static let ink2 = Color(hex: 0x5E5A52)
    public static let ink3 = Color(hex: 0x8B857A)
    public static let dark = Color(hex: 0x2B2B2B)
    public static let on = Color(hex: 0x34C759)
    public static let recommended = Color(hex: 0x23683F)

    public static func tone(_ i: Int) -> Color { return [amber, olive, bark][((i % 3) + 3) % 3] }
}

public extension Color {
    init(hex: UInt32) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255, opacity: 1)
    }
}

/// How a surface is drawn. `system` is Liquid Glass on macOS 26 and later and the standard material before;
/// `plain` is a flat fill, used by the picture tool only, since glass and materials can draw blank offscreen.
public enum SurfaceStyle: Sendable { case system, plain }

private struct SurfaceStyleKey: EnvironmentKey { static let defaultValue = SurfaceStyle.system }

public extension EnvironmentValues {
    var surfaceStyle: SurfaceStyle {
        get { self[SurfaceStyleKey.self] }
        set { self[SurfaceStyleKey.self] = newValue }
    }
}

struct Surface: ViewModifier {
    let radius: CGFloat
    @Environment(\.surfaceStyle) private var style
    @Environment(\.colorScheme) private var scheme

    @ViewBuilder
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        if style == .plain {
            content
                .background(shape.fill(scheme == .dark ? Color(white: 0.2, opacity: 0.92) : Color(white: 0.97, opacity: 0.9)))
                .overlay(shape.strokeBorder(Color.white.opacity(scheme == .dark ? 0.18 : 0.8), lineWidth: 1))
        } else {
            system(content, shape: shape)
        }
    }

    @ViewBuilder
    private func system(_ content: Content, shape: RoundedRectangle) -> some View {
        #if compiler(>=6.2)
        if #available(macOS 26, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            material(content, shape: shape)
        }
        #else
        material(content, shape: shape)
        #endif
    }

    private func material(_ content: Content, shape: RoundedRectangle) -> some View {
        content
            .background(shape.fill(.regularMaterial))
            .overlay(shape.strokeBorder(Color.black.opacity(0.18), lineWidth: 0.5))
    }
}

public extension View {
    func surface(radius: CGFloat = 22) -> some View { modifier(Surface(radius: radius)) }
    func inset(radius: CGFloat = 14) -> some View {
        background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(Color.primary.opacity(0.05)))
    }
}

// MARK: shapes

/// Eight sides: the stop sign.
public struct Octagon: Shape {
    public init() {}
    public func path(in r: CGRect) -> Path {
        return Path(octagonAt: CGPoint(x: r.midX, y: r.midY), radius: min(r.width, r.height) / 2)
    }
}

/// A shell cell, pointed at the top.
public struct Hexagon: Shape {
    public init() {}
    public func path(in r: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: r.midX, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX, y: r.minY + r.height * 0.25))
        p.addLine(to: CGPoint(x: r.maxX, y: r.minY + r.height * 0.75))
        p.addLine(to: CGPoint(x: r.midX, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX, y: r.minY + r.height * 0.75))
        p.addLine(to: CGPoint(x: r.minX, y: r.minY + r.height * 0.25))
        p.closeSubpath()
        return p
    }
}

/// The glyph: an octagon with a hex cell cut out. Fill with the even-odd rule.
public struct Glyph: Shape {
    public init() {}
    public func path(in r: CGRect) -> Path {
        func at(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            return CGPoint(x: r.minX + x / 16 * r.width, y: r.minY + y / 16 * r.height)
        }
        var p = Path()
        p.addLines([at(5.2, 1), at(10.8, 1), at(15, 5.2), at(15, 10.8), at(10.8, 15), at(5.2, 15), at(1, 10.8), at(1, 5.2)])
        p.closeSubpath()
        p.addLines([at(8, 4.6), at(10.9, 6.3), at(10.9, 9.7), at(8, 11.4), at(5.1, 9.7), at(5.1, 6.3)])
        p.closeSubpath()
        return p
    }
}

public extension Path {
    init(octagonAt c: CGPoint, radius r: CGFloat) {
        let a = r * 0.414
        self.init()
        addLines([CGPoint(x: c.x - a, y: c.y - r), CGPoint(x: c.x + a, y: c.y - r), CGPoint(x: c.x + r, y: c.y - a),
                  CGPoint(x: c.x + r, y: c.y + a), CGPoint(x: c.x + a, y: c.y + r), CGPoint(x: c.x - a, y: c.y + r),
                  CGPoint(x: c.x - r, y: c.y + a), CGPoint(x: c.x - r, y: c.y - a)])
        closeSubpath()
    }
}

/// A capsule with its corners cut like the stop sign.
public struct CutCorners: Shape {
    var cut: CGFloat
    public init(cut: CGFloat) { self.cut = cut }
    public func path(in r: CGRect) -> Path {
        var p = Path()
        p.addLines([CGPoint(x: r.minX + cut, y: r.minY), CGPoint(x: r.maxX - cut, y: r.minY), CGPoint(x: r.maxX, y: r.minY + cut),
                    CGPoint(x: r.maxX, y: r.maxY - cut), CGPoint(x: r.maxX - cut, y: r.maxY), CGPoint(x: r.minX + cut, y: r.maxY),
                    CGPoint(x: r.minX, y: r.maxY - cut), CGPoint(x: r.minX, y: r.minY + cut)])
        p.closeSubpath()
        return p
    }
}

/// The faint shell behind the panel's verdict, the one place the pattern shows.
public struct ShellTexture: View {
    public var fade: Bool
    public init(fade: Bool = true) { self.fade = fade }
    public var body: some View {
        Canvas { ctx, size in
            let w: CGFloat = 28, h: CGFloat = 48.5
            var path = Path()
            var y: CGFloat = 0
            while y < size.height {
                var x: CGFloat = 0
                while x < size.width {
                    path.addLines([CGPoint(x: x + 14, y: y), CGPoint(x: x + 28, y: y + 8.08), CGPoint(x: x + 28, y: y + 24.25),
                                   CGPoint(x: x + 14, y: y + 32.33), CGPoint(x: x, y: y + 24.25), CGPoint(x: x, y: y + 8.08)])
                    path.closeSubpath()
                    path.move(to: CGPoint(x: x, y: y + 40.4))
                    path.addLine(to: CGPoint(x: x + 14, y: y + 48.5))
                    path.addLine(to: CGPoint(x: x + 28, y: y + 40.4))
                    x += w
                }
                y += h
            }
            ctx.stroke(path, with: .color(.primary), lineWidth: 1.4)
        }
        .mask(LinearGradient(colors: [fade ? .clear : .black, .black], startPoint: .leading, endPoint: .center))
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// Moves are springs with no bounce; things that appear or leave ease out. Nothing appears from nothing.
public enum Motion {
    public static let move = Animation.spring(duration: 0.4, bounce: 0)
    public static let fade = Animation.easeOut(duration: 0.25)
    public static let appear = AnyTransition.opacity.combined(with: .scale(scale: 0.95))
}
