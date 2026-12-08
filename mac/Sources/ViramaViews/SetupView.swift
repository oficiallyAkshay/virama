import SwiftUI
import ViramaCore

public enum SetupPage: Int, CaseIterable, Sendable {
    case welcome = 1, helpers, trashPanda, fileWatcher, updates, counts, ready
    /// After the seven: "Virama is on", and the one error page.
    case on, needsNode

    public var scene: SetupScene {
        switch self {
        case .welcome: return .welcome
        case .helpers: return .helpers
        case .trashPanda: return .trashPanda
        case .fileWatcher: return .fileWatcher
        case .updates: return .updates
        case .counts: return .counts
        case .ready, .on: return .ready
        case .needsNode: return .node
        }
    }

    public var title: String {
        switch self {
        case .welcome: return "Stop your Mac from redlining"
        case .helpers: return "Which AI helpers do you use?"
        case .trashPanda: return "Better with Trash Panda"
        case .fileWatcher: return "Keep the file watcher small"
        case .updates: return "Stay up to date"
        case .counts: return "Help make Virama better"
        case .ready: return "Ready"
        case .on: return "Virama is on"
        case .needsNode: return "Virama needs Node.js"
        }
    }

    public var line: String {
        switch self {
        case .welcome: return "Virama makes AI test runs take turns."
        case .helpers: return "Their test runs take turns. The helpers keep working."
        case .trashPanda: return "It clears old copies when memory runs short."
        case .fileWatcher: return "Virama restarts it when it bloats. Nothing is lost."
        case .updates: return "Updates install only while your Mac is calm."
        case .counts: return "Share anonymous counts. Never names, files or code."
        case .ready: return "Virama lives in your menu bar."
        case .on: return "It steps in only when your Mac gets busy."
        case .needsNode: return "Install it, then try again."
        }
    }

    public var recommended: String? {
        switch self {
        case .trashPanda, .updates: return "Recommended"
        case .fileWatcher: return "Recommended \u{B7} asks your password once"
        default: return nil
        }
    }
}

public enum SetupStep: Equatable, Sendable {
    case next, back
    /// A yes or no page: take it or not, then move on.
    case choose(Bool)
    case toggle(Helper)
    case startAtLogin(Bool)
    case start, openPanel, getNode, tryNode
}

/// One setup page: the moving stage, one line of text, and the buttons.
public struct SetupView: View {
    let page: SetupPage
    let choices: SetupChoices
    let art: SetupArt
    let busy: Bool
    let error: String?
    let time: Double?
    let step: (SetupStep) -> Void

    public init(page: SetupPage, choices: SetupChoices, art: SetupArt, busy: Bool = false, error: String? = nil,
                time: Double? = nil, step: @escaping (SetupStep) -> Void = { _ in }) {
        self.page = page
        self.choices = choices
        self.art = art
        self.busy = busy
        self.error = error
        self.time = time
        self.step = step
    }

    public var body: some View {
        VStack(spacing: 0) {
            SceneStage(scene: page.scene, art: art, time: time)
                .padding(.horizontal, 20)
            VStack(spacing: 6) {
                Text(page.title).font(.system(size: 22, weight: .bold)).tracking(-0.3)
                Text(page.line).font(.system(size: 14)).foregroundStyle(Palette.ink2)
                extra
                if let error {
                    Text(error).font(.system(size: 12)).foregroundStyle(Palette.ink)
                        .fixedSize(horizontal: false, vertical: true).padding(.top, 6)
                }
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 26).padding(.top, 18)
            Spacer(minLength: 0)
            controls
                .padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 18)
        }
        .frame(width: 600, height: 420)
        .foregroundStyle(Palette.ink)
        .environment(\.colorScheme, .light)
    }

    @ViewBuilder
    private var extra: some View {
        switch page {
        case .helpers:
            HStack(spacing: 8) {
                ForEach(Helper.allCases) { chip($0) }
            }
            .padding(.top, 8)
        case .ready:
            Button(action: { step(.startAtLogin(!choices.startAtLogin)) }) {
                HStack(spacing: 10) {
                    SwitchView(on: choices.startAtLogin)
                    Text("Start at login").font(.system(size: 13))
                }
            }
            .buttonStyle(.plain)
            .padding(.top, 8)
        default:
            if let rec = page.recommended {
                Text(rec).font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.recommended)
                    .padding(.horizontal, 8).padding(.vertical, 2)
                    .background(Capsule().fill(Palette.recommended.opacity(0.14)))
                    .padding(.top, 4)
            }
        }
    }

    private func chip(_ helper: Helper) -> some View {
        let on = choices.helpers.contains(helper)
        let image = helper == .claude ? art.claude : helper == .cursor ? art.cursor : nil
        return Button(action: { step(.toggle(helper)) }) {
            HStack(spacing: 7) {
                if let image {
                    image.resizable().scaledToFit().frame(width: 18, height: 18)
                } else {
                    Text(String(helper.name.prefix(1))).font(.system(size: 11, weight: .bold)).foregroundStyle(.white)
                        .frame(width: 18, height: 18).background(RoundedRectangle(cornerRadius: 5).fill(Palette.ink))
                }
                Text(helper.name).font(.system(size: 13, weight: .semibold))
                ZStack {
                    Circle().strokeBorder(Palette.ink3, lineWidth: on ? 0 : 1.5)
                    if on {
                        Circle().fill(Palette.ink)
                        Image(systemName: "checkmark").font(.system(size: 8, weight: .bold)).foregroundStyle(.white)
                    }
                }
                .frame(width: 15, height: 15)
            }
            .padding(.leading, 9).padding(.trailing, 12).padding(.vertical, 7)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.white.opacity(on ? 0.9 : 0.55)))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(on ? Palette.ink : Color.black.opacity(0.07), lineWidth: on ? 1.5 : 1))
            .opacity(on ? 1 : 0.55)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private var controls: some View {
        HStack(spacing: 8) {
            if page.rawValue <= 7 {
                HStack(spacing: 5) {
                    ForEach(1...7, id: \.self) { i in
                        Hexagon().fill(i < page.rawValue ? Palette.olive : i == page.rawValue ? Palette.amber : Color.black.opacity(0.14))
                            .frame(width: 10, height: 11.5)
                    }
                }
                .accessibilityElement()
                .accessibilityLabel("Page \(page.rawValue) of 7")
            }
            Spacer()
            switch page {
            case .welcome: CapsuleButton("Get started") { step(.next) }
            case .helpers:
                CapsuleButton("Back", secondary: true) { step(.back) }
                CapsuleButton("Next", enabled: !choices.helpers.isEmpty) { step(.next) }
            case .trashPanda: yesNo("Not now", "Use together")
            case .fileWatcher, .updates: yesNo("Not now", "Turn on")
            case .counts: yesNo("No thanks", "Share counts")
            case .ready:
                CapsuleButton("Back", secondary: true, enabled: !busy) { step(.back) }
                CapsuleButton(busy ? "Starting\u{2026}" : "Start Virama", enabled: !busy) { step(.start) }
            case .on: CapsuleButton("Open Virama") { step(.openPanel) }
            case .needsNode:
                CapsuleButton("Get Node.js", secondary: true) { step(.getNode) }
                CapsuleButton("Try again") { step(.tryNode) }
            }
        }
    }

    @ViewBuilder
    private func yesNo(_ no: String, _ yes: String) -> some View {
        CapsuleButton(no, secondary: true) { step(.choose(false)) }
        CapsuleButton(yes) { step(.choose(true)) }
    }
}
