import SwiftUI
import ViramaCore

// Keeping code folders out of Spotlight. The sheet explains before macOS asks: what changes, why, the folders,
// and how to undo it. Its two options are the buttons; the footer holds only "Not now" and the undo line.

/// Where the sheet is.
public enum SpotlightStep: Equatable, Sendable {
    /// The choice: the helper, or the person adds the folders.
    case choose
    /// macOS opened Login Items; Virama waits for the helper's switch.
    case approve
    /// The helper ran: the count read back from Spotlight's own list.
    case done(String)
    /// The helper is refused or cannot run; says why.
    case failed(String)
}

public enum SpotlightAction: Equatable, Sendable {
    case useHelper, manual, notNow, openLoginItems, close
}

public struct SpotlightSheet: View {
    let step: SpotlightStep
    let folders: [String]
    let act: (SpotlightAction) -> Void

    public init(step: SpotlightStep, folders: [String], act: @escaping (SpotlightAction) -> Void = { _ in }) {
        self.step = step
        self.folders = folders
        self.act = act
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            switch step {
            case .choose: choose
            case .approve: approve
            case .done(let summary): done(summary)
            case .failed(let why): failed(why)
            }
        }
        .font(.system(size: 13))
        .padding(22)
        .frame(width: 460, alignment: .leading)
        .surface(radius: 26)
    }

    private var title: some View {
        Text("Exclude code folders from Spotlight").font(.system(size: 17, weight: .semibold))
    }

    private var list: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("\(folders.count) folder\(folders.count == 1 ? "" : "s") stay out of Spotlight").font(.system(size: 11)).foregroundStyle(.secondary)
            // A short list shows whole; a long one scrolls.
            if folders.count <= 6 {
                rows
            } else {
                ScrollView { rows }.frame(maxHeight: 112)
            }
        }
        .padding(10)
        .inset(radius: 12)
    }

    private var rows: some View {
        VStack(alignment: .leading, spacing: 3) {
            ForEach(folders, id: \.self) { Text($0).font(.system(size: 12, design: .monospaced)).lineLimit(1).truncationMode(.middle) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var choose: some View {
        title
        Text("Spotlight re-reads every file your agents write, and can take up to 2 CPU cores from their work.")
            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        list
        option(title: "Update System Settings", badge: "Recommended",
               text: "macOS asks you once. Virama adds new code folders each hour. Nothing is ever removed from the list.",
               warning: nil, action: .useHelper)
        option(title: "I'll move the folders myself", badge: nil, text: nil,
               warning: "Nothing will keep the list updated. New code folders stay indexed until you add them.", action: .manual)
        HStack {
            Button(action: { act(.notNow) }) { Text("Not now").underline().foregroundStyle(.secondary) }.buttonStyle(.plain)
            Spacer()
            Text("Undo any time from the menu bar").font(.system(size: 11.5)).foregroundStyle(.secondary)
        }
    }

    private func option(title: String, badge: String?, text: String?, warning: String?, action: SpotlightAction) -> some View {
        Button(action: { act(action) }) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text(title).font(.system(size: 13.5, weight: .semibold))
                        if let badge {
                            Text(badge).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(.white)
                                .padding(.horizontal, 7).padding(.vertical, 2).background(Capsule().fill(Palette.recommended))
                        }
                    }
                    if let text { Text(text).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                    if let warning {
                        Label(warning, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Palette.amber)
                            .font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(.tertiary).padding(.top, 2)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .inset(radius: 14)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }

    @ViewBuilder private var approve: some View {
        title
        Text("macOS opened System Settings, Login Items. Under Allow in the Background, turn on \u{201C}\(Spotlight.executable)\u{201D}. macOS asks for your password or Touch ID once.")
            .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 8) {
            Image(systemName: "hourglass").foregroundStyle(.secondary)
            Text("Waiting for the switch").foregroundStyle(.secondary)
        }
        HStack {
            Button(action: { act(.manual) }) { Text("I'll move the folders myself").underline().foregroundStyle(.secondary) }.buttonStyle(.plain)
            Spacer()
            CapsuleButton("Open Login Items", secondary: true) { act(.openLoginItems) }
        }
    }

    @ViewBuilder private func done(_ summary: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "checkmark.circle.fill").font(.system(size: 22)).foregroundStyle(Palette.on)
            Text(summary).font(.system(size: 17, weight: .semibold))
        }
        Text("Checked against Spotlight\u{2019}s own list. Virama adds new code folders each hour. To undo, turn off \u{201C}Keep code folders out of Spotlight\u{201D} in Virama\u{2019}s settings, or the item in Login Items.")
            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        HStack { Spacer(); CapsuleButton("Done") { act(.close) } }
    }

    @ViewBuilder private func failed(_ why: String) -> some View {
        title
        Label(why, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Palette.amber).fixedSize(horizontal: false, vertical: true)
        Text("You can add the folders yourself in Spotlight settings. No password is needed.").foregroundStyle(.secondary)
        HStack {
            Button(action: { act(.notNow) }) { Text("Not now").underline().foregroundStyle(.secondary) }.buttonStyle(.plain)
            Spacer()
            CapsuleButton("I'll move the folders myself") { act(.manual) }
        }
    }
}

/// The small window beside Spotlight settings: each folder to drag into Search Privacy, ticked once Spotlight
/// returns nothing from it.
public struct SpotlightGuide: View {
    public struct Row: Identifiable, Equatable, Sendable {
        public var id: String { return path }
        public let path: String
        public let shown: String
        public let done: Bool
        public init(path: String, shown: String, done: Bool) {
            self.path = path
            self.shown = shown
            self.done = done
        }
    }

    let rows: [Row]
    let close: () -> Void

    public init(rows: [Row], close: @escaping () -> Void = {}) {
        self.rows = rows
        self.close = close
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Drag each folder into Search Privacy").font(.system(size: 14, weight: .semibold))
            Text("In Spotlight settings, open Search Privacy, then drag each folder below into its list.")
                .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(rows) { row in
                        HStack(spacing: 8) {
                            Image(systemName: row.done ? "checkmark.circle.fill" : "folder.fill")
                                .foregroundStyle(row.done ? Palette.on : Palette.amber)
                            Text(row.shown).font(.system(size: 12, design: .monospaced)).lineLimit(1).truncationMode(.middle)
                                .foregroundStyle(row.done ? .secondary : .primary)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 8).padding(.vertical, 5)
                        .inset(radius: 8)
                        .onDrag { NSItemProvider(object: URL(fileURLWithPath: row.path) as NSURL) }
                        .accessibilityLabel(row.shown)
                        .accessibilityValue(row.done ? "Added" : "Not added")
                    }
                }
            }
            .frame(maxHeight: 300)
            HStack {
                Text("\(rows.filter(\.done).count) of \(rows.count) added").font(.system(size: 11.5)).foregroundStyle(.secondary)
                Spacer()
                CapsuleButton("Done", secondary: true, action: close)
            }
        }
        .padding(16)
        .frame(width: 320, alignment: .leading)
        .surface(radius: 20)
    }
}

/// The menu bar warning of the manual way: a code folder Spotlight still indexes.
public struct SpotlightWarning: View {
    let text: String
    let addInSettings: () -> Void
    let useHelper: () -> Void

    public init(text: String, addInSettings: @escaping () -> Void = {}, useHelper: @escaping () -> Void = {}) {
        self.text = text
        self.addInSettings = addInSettings
        self.useHelper = useHelper
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(text, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Palette.amber).font(.system(size: 12.5, weight: .semibold))
            HStack(spacing: 14) {
                Button(action: addInSettings) { Text("Add it in Spotlight settings").underline() }.buttonStyle(.plain)
                Button(action: useHelper) { Text("Let Virama keep the list updated").underline() }.buttonStyle(.plain)
            }
            .font(.system(size: 12))
        }
        .padding(12)
        .frame(width: 340, alignment: .leading)
        .surface(radius: 16)
    }
}
