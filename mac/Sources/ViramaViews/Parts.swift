import AppKit
import SwiftUI
import ViramaCore

/// One shell cell per run: filled while held, an outline once resumed.
public struct ShellCells: View {
    let held: Int
    let resumed: Int

    public init(held: Int, resumed: Int = 0) {
        self.held = held
        self.resumed = resumed
    }

    public var body: some View {
        HStack(spacing: 2) {
            ForEach(0..<min(held, 12), id: \.self) { i in
                Hexagon().fill(Palette.tone(i)).frame(width: 11, height: 12.5).transition(Motion.appear)
            }
            ForEach(0..<resumed, id: \.self) { _ in
                Hexagon().stroke(Palette.ink3, lineWidth: 1.4).frame(width: 10, height: 11.5)
            }
        }
        .animation(Motion.move, value: held)
        .accessibilityElement()
        .accessibilityLabel("\(held) held, \(resumed) resumed")
    }
}

struct PanelHead: View {
    let title: String
    let sub: String
    var badge: LoadPanel.Badge = .none
    var critical = false
    var held = 0
    var resumed = 0

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.system(size: 26, weight: .bold)).tracking(-0.5).monospacedDigit()
                Text(sub).font(.system(size: 12)).foregroundStyle(.secondary).monospacedDigit()
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 6) {
                switch badge {
                case .hot:
                    Text("Hot").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(.white)
                        .padding(.horizontal, 10).padding(.vertical, 3)
                        .background(CutCorners(cut: 6).fill(Palette.stop))
                case .watchOnly:
                    Text("Watch only").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(.secondary)
                        .padding(.horizontal, 8).padding(.vertical, 2)
                        .overlay(Capsule().strokeBorder(Color.secondary, lineWidth: 1))
                case .none:
                    if critical {
                        Text("Critical").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(.white)
                            .padding(.horizontal, 8).padding(.vertical, 2).background(Capsule().fill(Color.black))
                    }
                }
                if held > 0 { ShellCells(held: held, resumed: resumed) }
            }
        }
        .padding(2)
        .background(alignment: .trailing) {
            ShellTexture().frame(width: 190).opacity(0.07)
        }
        .clipped()
    }
}

struct MeterView: View {
    let meter: Meter
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(spacing: 4) {
            if !meter.left.isEmpty {
                HStack {
                    Text(meter.left).fontWeight(.semibold)
                    Spacer()
                    Text(meter.right).foregroundStyle(.secondary)
                }
                .font(.system(size: 11.5)).monospacedDigit()
            }
            GeometryReader { geo in
                let w = geo.size.width
                ZStack(alignment: .leading) {
                    // Each bar names its height: the 18 pt mark would otherwise stretch them.
                    Capsule().fill(Color.primary.opacity(0.08)).frame(height: 8)
                    Capsule().fill(meter.red ? Palette.stop : Color.primary.opacity(0.82))
                        .frame(width: max(8, meter.fraction * w), height: 8)
                    if let cool = meter.coolAt {
                        Rectangle().fill(Color.primary.opacity(0.3)).frame(width: 1.5, height: 14).offset(x: cool * w)
                    }
                    if let step = meter.stepAt {
                        // The mark Virama steps in at: a small stop sign on the track.
                        ZStack {
                            Octagon().fill(scheme == .dark ? Color(hex: 0x2C2C34) : Color.white).frame(width: 18, height: 18)
                            Octagon().fill(meter.red ? Palette.stop : Color(white: scheme == .dark ? 0.93 : 0.07)).frame(width: 15, height: 15)
                        }
                        .offset(x: step * w - 9)
                    }
                }
                .frame(height: 8)
                .animation(Motion.move, value: meter.fraction)
            }
            .frame(height: 8)
        }
        .accessibilityElement()
        .accessibilityLabel(meter.left.isEmpty ? "Used" : meter.left)
        .accessibilityValue(meter.right.isEmpty ? "\(Int(meter.fraction * 100)) percent" : meter.right)
    }
}

struct RowView: View {
    let row: Row

    var body: some View {
        HStack(spacing: 8) {
            if let tone = row.cell {
                Hexagon().fill(Palette.tone(tone)).frame(width: 11, height: 12.5)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(row.title).font(.system(size: 12.5)).lineLimit(1)
                if !row.sub.isEmpty {
                    Text(row.sub).font(.system(size: 11.5)).foregroundStyle(.secondary).lineLimit(1).monospacedDigit()
                }
            }
            Spacer(minLength: 8)
            Text(row.figure).monospacedDigit().lineLimit(1)
                .font(.system(size: row.quiet ? 12 : 12.5, weight: row.quiet ? .regular : .semibold))
                .foregroundStyle(row.quiet ? Color.secondary : Color.primary)
        }
        .padding(.vertical, 6)
    }
}

struct BlockView: View {
    let title: String
    let right: String
    let rows: [Row]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !title.isEmpty {
                HStack {
                    Text(title).foregroundStyle(.secondary)
                    Spacer()
                    Text(right).monospacedDigit()
                }
                .font(.system(size: 11))
                .padding(.vertical, 2)
                Divider().opacity(0.5).padding(.top, 2)
            }
            ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                if i > 0 { Divider().opacity(0.5) }
                RowView(row: row)
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .inset()
    }
}

struct SayBlock: View {
    let text: String
    var body: some View {
        Text(text).font(.system(size: 12.5)).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10).inset()
    }
}

/// A line of news with an optional word to press. `error` is the black banner of a failed command.
struct Banner: View {
    let title: String
    let text: String
    var error = false
    var actionTitle: String?
    var action: () -> Void = {}

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            (Text(title).fontWeight(.semibold) + Text(" " + text))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let actionTitle {
                Button(action: action) { Text(actionTitle).fontWeight(.semibold).underline() }.buttonStyle(.plain).fixedSize()
            }
        }
        .font(.system(size: 12.5))
        .foregroundStyle(error ? Color.white : Color.primary)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(error ? Color(white: 0.07) : Color.primary.opacity(0.07)))
    }
}

private struct FlatButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        return configuration.label.opacity(configuration.isPressed ? 0.8 : 1)
    }
}

/// The dark capsule button, or the quiet one.
public struct CapsuleButton: View {
    let title: String
    var secondary = false
    var enabled = true
    var busy = false
    var wide = false
    let action: () -> Void
    @Environment(\.colorScheme) private var scheme

    public init(_ title: String, secondary: Bool = false, enabled: Bool = true, busy: Bool = false, wide: Bool = false, action: @escaping () -> Void = {}) {
        self.title = title
        self.secondary = secondary
        self.enabled = enabled
        self.busy = busy
        self.wide = wide
        self.action = action
    }

    public var body: some View {
        let dark = scheme == .dark
        Button(action: action) {
            Text(title).font(.system(size: 13, weight: .semibold)).monospacedDigit().lineLimit(1)
                .foregroundStyle(secondary ? Color.primary : dark ? Color.black : Color.white)
                .padding(.horizontal, 18)
                .frame(maxWidth: wide ? .infinity : nil, minHeight: 32)
                .background(Capsule().fill(secondary ? Color.primary.opacity(0.08) : dark ? Color.white.opacity(0.9) : Color(white: 0.08, opacity: 0.86)))
                .contentShape(Capsule())
        }
        // The plain style dims a disabled label on its own, which left it unreadable; dim the whole capsule once.
        .buttonStyle(FlatButtonStyle())
        .disabled(!enabled || busy)
        .compositingGroup()
        .opacity(busy ? 0.7 : enabled ? 1 : 0.45)
        .fixedSize(horizontal: !wide, vertical: true)
    }
}

struct FootView: View {
    let foot: Foot
    var onUpdate: () -> Void = {}

    var body: some View {
        HStack(spacing: 8) {
            Text(foot.left)
            if foot.updateButton {
                Button(action: onUpdate) {
                    Text("Update now").fontWeight(.semibold).foregroundStyle(.primary)
                        .padding(.horizontal, 10).padding(.vertical, 3)
                        .background(Capsule().fill(Color.primary.opacity(0.08)))
                }
                .buttonStyle(.plain)
            }
            Spacer()
            Text(foot.right).foregroundStyle(.tertiary)
        }
        .font(.system(size: 12)).foregroundStyle(.secondary)
    }
}

public enum PanelTab: Equatable, Sendable { case load, disk }

struct TabBar: View {
    let selected: PanelTab
    let disk: String
    let alert: Bool
    let pick: (PanelTab) -> Void

    var body: some View {
        HStack(spacing: 2) {
            item(.load, "Load", "", false)
            item(.disk, "Disk", disk, alert)
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.primary.opacity(0.06)))
    }

    private func item(_ tab: PanelTab, _ name: String, _ small: String, _ bold: Bool) -> some View {
        Button(action: { pick(tab) }) {
            HStack(spacing: 4) {
                Text(name).fontWeight(selected == tab ? .semibold : .regular)
                if !small.isEmpty {
                    Text(small).font(.system(size: 11)).fontWeight(bold ? .bold : .regular)
                        .foregroundStyle(selected == tab ? (bold ? Palette.ink : Palette.ink3) : (bold ? Color.primary : Color.secondary))
                }
            }
            .font(.system(size: 12.5)).monospacedDigit()
            // The chosen tab is a light pill in both looks, so its words are dark in both.
            .foregroundStyle(selected == tab ? Palette.ink : Color.secondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(selected == tab ? Color.white.opacity(0.85) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected == tab ? .isSelected : [])
    }
}

/// A switch drawn by hand, so it also draws into pictures.
public struct SwitchView: View {
    let on: Bool
    public init(on: Bool) { self.on = on }
    public var body: some View {
        Capsule().fill(on ? Palette.on : Color.primary.opacity(0.18))
            .frame(width: 30, height: 18)
            .overlay(alignment: on ? .trailing : .leading) {
                Circle().fill(Color.white).shadow(color: .black.opacity(0.2), radius: 1, y: 1)
                    .frame(width: 14, height: 14).padding(2)
            }
            .animation(Motion.move, value: on)
    }
}
