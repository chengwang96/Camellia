import SwiftUI
import UIKit

/// The same start page Android presents: two equal choices, followed by the
/// settings entry. Readiness changes the remote action line, not the shape of
/// the page, so neither half of the product disappears while it is set up.
struct HomeView: View {
    let onLocalChat: () -> Void
    let onRemoteControl: () -> Void
    let onSettings: () -> Void
    let onMobileAccess: () -> Void

    @EnvironmentObject private var model: AppModel

    var body: some View {
        Group {
            if model.startupAnimationPending {
                StartupView(stage: model.startupStage,
                            workbench: model.startupWorkbench,
                            chinese: model.usesChinese,
                            onSkip: model.finishStartupAnimation,
                            onNetwork: {
                                model.finishStartupAnimation()
                                onMobileAccess()
                            })
                    .task {
                        guard !model.conversations.isEmpty else { return }
                        await finishLaunch(after: 650_000_000)
                    }
                    .task(id: model.startupStage) {
                        guard !model.startupStage.waiting else { return }
                        guard model.startupWorkbench != .loaded else {
                            await finishLaunch(after: 500_000_000)
                            return
                        }
                        try? await Task.sleep(nanoseconds: 12_000_000_000)
                        guard !Task.isCancelled else { return }
                        model.reachStartupWorkbenchDeadline()
                        await finishLaunch(after: 500_000_000)
                    }
                    .task(id: model.startupWorkbench) {
                        guard model.startupWorkbench == .loaded && !model.startupStage.waiting else { return }
                        await finishLaunch(after: 500_000_000)
                    }
                    .onDisappear(perform: model.finishStartupAnimation)
            } else {
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        brand

                        Text("开始工作")
                            .font(.system(size: Palette.textHero))
                            .foregroundColor(Palette.ink)
                            .padding(.top, 30)
                            .padding(.bottom, 6)

                        Text("选择一种方式，继续你的工作。")
                            .font(.system(size: Palette.textBody))
                            .foregroundColor(Palette.muted)
                            .padding(.bottom, 18)

                        homeCard(
                            title: "本地聊天",
                            detail: isPad ? "平板直连 API，在本地工作区中继续会话。"
                                          : "手机直连 API，在本地工作区中继续会话。",
                            actionTitle: "进入本地聊天",
                            systemImage: isPad ? "ipad" : "iphone",
                            enabled: true,
                            busy: false,
                            action: onLocalChat)

                        homeCard(
                            title: "远程控制",
                            detail: "连接你的电脑，查看会话并继续远程工作。",
                            actionTitle: remoteAction,
                            systemImage: "desktopcomputer",
                            enabled: model.remoteReady,
                            busy: model.remoteEntryState == .connecting,
                            problem: model.remoteEntryState == .failed,
                            action: onRemoteControl)

                        if model.remoteEntryState == .offline || model.remoteEntryState == .failed {
                            Button("重试连接", action: model.retryRemoteEntry)
                                .font(.system(size: Palette.textInput, weight: .medium))
                                .foregroundColor(Palette.accent)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .buttonStyle(.plain)
                                .padding(.bottom, 16)
                        }

                        if model.remoteEntryState == .signIn || model.remoteEntryState == .timedOut {
                            Button("前往手机访问", action: onMobileAccess)
                                .font(.system(size: Palette.textInput, weight: .medium))
                                .foregroundColor(Palette.accent)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .buttonStyle(.plain)
                                .padding(.bottom, 16)
                        }

                        settingsEntry
                    }
                    .padding(.horizontal, 18)
                    .padding(.top, 12)
                    .padding(.bottom, 24)
                }
            }
        }
        .background(Palette.background.ignoresSafeArea())
    }

    @MainActor
    private func finishLaunch(after duration: UInt64) async {
        try? await Task.sleep(nanoseconds: duration)
        if !Task.isCancelled { model.finishStartupAnimation() }
    }

    private var brand: some View {
        HStack(spacing: 10) {
            if let image = appIcon {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 32, height: 32)
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            Text("Camellia")
                .font(.system(size: Palette.textRow, weight: .medium))
                .foregroundColor(Palette.ink)
        }
        .frame(minHeight: 48)
    }

    private var appIcon: UIImage? {
        if let image = UIImage(contentsOfFile: Bundle.main.bundlePath + "/CamelliaBrand.png") { return image }
        let names = ["AppIcon60x60@3x", "AppIcon60x60@2x", "AppIcon60x60"]
        for name in names {
            if let path = Bundle.main.path(forResource: name, ofType: "png"),
               let image = UIImage(contentsOfFile: path) {
                return image
            }
        }
        return nil
    }

    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    private var remoteAction: String {
        switch model.remoteEntryState {
        case .ready: return "进入远程控制"
        case .connecting: return "正在连接网络…"
        case .offline: return "网络已断开，等待联网"
        case .signIn: return "请先在「设置 → 手机访问」登录或授权设备"
        case .timedOut: return "连接超时，请重试或在「设置 → 手机访问」检查"
        case .failed: return "网络初始化失败，请重试"
        }
    }

    private func homeCard(title: String, detail: String, actionTitle: String,
                          systemImage: String, enabled: Bool, busy: Bool, problem: Bool = false,
                          action: @escaping () -> Void) -> some View {
        Button(action: { if enabled { action() } }) {
            VStack(alignment: .leading, spacing: 0) {
                MobileLineIcon(name: systemImage, size: 20)
                    .foregroundColor(Palette.accent)
                    .frame(width: 36, height: 36)
                    .background(RoundedRectangle(cornerRadius: Palette.radius, style: .continuous)
                        .fill(Palette.surface))

                Text(LocalizedStringKey(title))
                    .font(.system(size: Palette.textCard, weight: .medium))
                    .foregroundColor(Palette.ink)
                    .padding(.top, 10)
                    .padding(.bottom, 4)

                Text(LocalizedStringKey(detail))
                    .font(.system(size: Palette.textNote))
                    .foregroundColor(Palette.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 8) {
                    Text(LocalizedStringKey(actionTitle))
                        .font(.system(size: Palette.textInput))
                        .foregroundColor(problem ? Palette.error : enabled ? Palette.accent : Palette.muted)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 8)
                    if busy {
                        ProgressView().progressViewStyle(.circular)
                    } else if enabled {
                        Text("↗")
                            .font(.system(size: Palette.textDisplay))
                            .foregroundColor(Palette.accent)
                    }
                }
                .padding(.top, 10)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Palette.homeRadius, style: .continuous)
                .fill(Palette.background))
            .overlay(RoundedRectangle(cornerRadius: Palette.homeRadius, style: .continuous)
                .stroke(Palette.homeCardEdge, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .allowsHitTesting(enabled)
        .padding(.bottom, 16)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(enabled ? .isButton : [])
    }

    private var settingsEntry: some View {
        Button(action: onSettings) {
            HStack(spacing: 14) {
                MobileLineIcon(name: "settings", size: 24)
                    .foregroundColor(Palette.muted)
                    .frame(width: 24, height: 24)
                VStack(alignment: .leading, spacing: 3) {
                    Text("设置")
                        .font(.system(size: Palette.textRow))
                        .foregroundColor(Palette.ink)
                    Text("供应商与 Key、通用、已归档、手机访问")
                        .font(.system(size: Palette.textSmall))
                        .foregroundColor(Palette.muted)
                        .lineLimit(1)
                        .minimumScaleFactor(0.65)
                        .layoutPriority(1)
                }
                Spacer(minLength: 8)
                MobileLineIcon(name: "right", size: 18)
                    .foregroundColor(Palette.muted)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, minHeight: 72, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Palette.homeRadius, style: .continuous)
                .fill(Palette.surface))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
    }
}

/// The launch page for a paired cold start: the cat brand, the live stage,
/// and an exit to the ordinary Home screen.
struct StartupView: View {
    let stage: StartupStage
    let workbench: StartupWorkbenchProgress
    let chinese: Bool
    let onSkip: () -> Void
    var onNetwork: () -> Void = {}
    @State private var appeared = false

    var body: some View {
        GeometryReader { viewport in
            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    brand
                    headlineBlock
                    progressCard
                    stepList
                    skipButton
                    if stage == .signIn || stage == .offline || stage == .failed {
                        networkButton
                    }
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 24)
                .frame(maxWidth: 440, alignment: .leading)
                .frame(maxWidth: .infinity,
                       minHeight: viewport.size.height,
                       alignment: .center)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear { appeared = true }
    }

    private var brand: some View {
        Group {
            if let image = brandImage {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            } else {
                Image(systemName: "cat.fill")
                    .font(.system(size: 60))
                    .foregroundColor(Palette.accent)
            }
        }
        .frame(width: 72, height: 72)
        .padding(.bottom, 22)
    }

    private var headlineBlock: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(headline)
                .font(.system(size: 28, weight: .semibold))
                .foregroundColor(Palette.ink)
                .padding(.bottom, 8)
            Text(explanation)
                .font(.system(size: Palette.textInput))
                .foregroundColor(Palette.muted)
                .lineSpacing(5)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 24)
        }
    }

    private var progressCard: some View {
        HStack(spacing: 10) {
            progressMark
            GeometryReader { geometry in
                ZStack(alignment: .leading) {
                    Capsule().fill(Palette.progressTrack)
                    Capsule().fill(Palette.accent)
                        .frame(width: max(0, geometry.size.width * (appeared ? progress : 0)))
                        .animation(.easeOut(duration: 0.34), value: appeared ? progress : 0)
                }
            }
            .frame(height: 4)
            Text("\(stepIndex + 1)/\(stepTitles.count)")
                .font(.system(size: Palette.textSmall))
                .foregroundColor(Palette.muted)
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Palette.homeRadius, style: .continuous)
            .fill(Palette.surface))
        .padding(.bottom, 22)
    }

    private var stepList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(stepTitles.indices, id: \.self) { index in
                stepRow(index)
            }
        }
        .padding(.bottom, 12)
    }

    private var skipButton: some View {
        Button(action: onSkip) {
            Text(chinese ? "跳过，先进入工作台" : "Skip and open Home")
                .font(.system(size: Palette.textInput, weight: .medium))
                .foregroundColor(Palette.muted)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
        .buttonStyle(.plain)
    }

    private var networkButton: some View {
        Button(action: onNetwork) {
            Text(chinese ? "打开手机访问" : "Open mobile access")
                .font(.system(size: Palette.textInput, weight: .medium))
                .foregroundColor(Palette.accent)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var progressMark: some View {
        if stage == .failed || stage == .ready && workbench == .loaded {
            ZStack {
                Circle().fill(stage == .failed ? Palette.error : Palette.success)
                Text(stage == .failed ? "!" : "✓")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundColor(Palette.background)
            }
            .frame(width: 18, height: 18)
        } else {
            ProgressView().scaleEffect(0.72)
                .frame(width: 18, height: 18)
        }
    }

    private var brandImage: UIImage? {
        UIImage(contentsOfFile: Bundle.main.bundlePath + "/CamelliaBrand.png")
    }

    private var stepTitles: [String] {
        chinese ? ["准备网络组件", "连接内置网络", "连接电脑", "载入工作台"]
                : ["Prepare network", "Connect network", "Connect computer", "Load workbench"]
    }

    private var stepIndex: Int {
        switch stage {
        case .preparing, .failed: return 0
        case .starting, .signIn, .offline: return 1
        case .ready: return workbench == .connecting ? 2 : 3
        }
    }

    private var progress: CGFloat {
        switch stage {
        case .preparing, .failed: return 0.30
        case .starting, .signIn, .offline: return 0.55
        case .ready:
            switch workbench {
            case .connecting: return 0.76
            case .loading: return 0.88
            case .loaded: return 1
            }
        }
    }

    @ViewBuilder
    private func stepRow(_ index: Int) -> some View {
        HStack(alignment: .top, spacing: 12) {
            stepMark(index)
            VStack(alignment: .leading, spacing: 1) {
                Text(stepTitles[index])
                    .font(.system(size: Palette.textInput, weight: .medium))
                    .foregroundColor(index > stepIndex ? Palette.muted : Palette.ink)
                Text(stepNote(index))
                    .font(.system(size: Palette.textNote))
                    .foregroundColor(stepFailed(index) ? Palette.error : Palette.muted)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 8)
        .animation(.easeOut(duration: 0.18), value: progress)
    }

    private func stepFailed(_ index: Int) -> Bool {
        stage == .failed && index == stepIndex
    }

    private func stepDone(_ index: Int) -> Bool {
        (stage == .ready && workbench == .loaded) || index < stepIndex
    }

    @ViewBuilder
    private func stepMark(_ index: Int) -> some View {
        ZStack {
            if stepDone(index) {
                Circle().fill(Palette.success)
                Text("✓").font(.system(size: 9, weight: .bold)).foregroundColor(Palette.background)
            } else if stepFailed(index) {
                Circle().fill(Palette.error)
                Text("!").font(.system(size: 9, weight: .bold)).foregroundColor(Palette.background)
            } else if index == stepIndex {
                ProgressView().scaleEffect(0.62)
            } else {
                Circle().stroke(Palette.cardBorder, lineWidth: 1.4)
            }
        }
        .frame(width: 20, height: 20)
    }

    private func stepNote(_ index: Int) -> String {
        if stepDone(index) { return chinese ? "已完成" : "Done" }
        if stepFailed(index) { return chinese ? "启动失败" : "Failed" }
        if index > stepIndex { return chinese ? "等待" : "Waiting" }
        if stage == .signIn && index == 1 { return chinese ? "等待登录…" : "Waiting for sign-in…" }
        if stage == .offline && index == 1 { return chinese ? "等待网络连接…" : "Waiting for the network…" }
        if index >= 2 { return chinese ? "后台进行中…" : "Continuing in the background…" }
        return chinese ? "正在进行…" : "In progress…"
    }

    private var headline: String {
        switch stage {
        case .preparing, .starting: return chinese ? "正在准备网络" : "Preparing the network"
        case .signIn: return chinese ? "需要登录网络" : "Sign in to the network"
        case .offline: return chinese ? "等待网络连接" : "Waiting for the network"
        case .failed: return chinese ? "网络未能启动" : "The network did not start"
        case .ready: return chinese ? "网络已就绪" : "Network ready"
        }
    }

    private var explanation: String {
        switch stage {
        case .preparing, .starting:
            return chinese ? "Camellia 先在后台启动内置网络和账号连接。\n准备好后会直接进入工作台。"
                           : "Camellia starts the embedded network and account connection in the background.\nHome opens as soon as it is ready."
        case .signIn:
            return chinese ? "请在「设置 → 手机访问」完成登录，登录后会进入工作台。"
                           : "Sign in from Settings → Mobile access, then Home will open."
        case .offline:
            return chinese ? "连接 Wi-Fi 或移动数据后会自动继续。"
                           : "Connect Wi-Fi or mobile data and the launch page will continue."
        case .failed:
            return chinese ? "请打开手机访问检查网络，或重新打开 Camellia。"
                           : "Open mobile access to check the network, or reopen Camellia."
        case .ready:
            if workbench == .loaded { return chinese ? "正在进入工作台…" : "Opening Home…" }
            return chinese ? "马上进入工作台，电脑同步在后台继续。"
                           : "Home opens shortly while computer sync continues in the background."
        }
    }
}
