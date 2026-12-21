import SwiftUI

/// The floating return-to-end control shared by remote and local conversations.
///
/// Its visibility follows the transcript's distance from the end rather than
/// the presence of a running reply, so it works equally for history, streamed
/// output and long finished answers.
struct JumpToLatestButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            MobileLineIcon(name: "down", size: 20)
                .foregroundColor(Palette.ink)
                .frame(width: 44, height: 44)
                .background(
                    Circle()
                        .fill(Palette.card)
                        .shadow(color: .black.opacity(0.14), radius: 9, y: 3)
                )
                .overlay(Circle().stroke(Palette.separator, lineWidth: 1))
                .contentShape(Circle())
        }
        .buttonStyle(ComposerPressStyle())
        .accessibilityLabel(Text(LocalizedStringKey("回到底部")))
    }
}

/// Positions the return control just above the composer in a chat page.
///
/// The composer reports its top edge in the page's coordinate space. Passing
/// the page height too keeps the bottom padding correct through keyboard and
/// rotation changes without putting the button in the dock's layout.
struct JumpToLatestPlacement: View {
    let composerTop: CGFloat?
    let pageHeight: CGFloat
    let action: () -> Void

    var body: some View {
        if let composerTop {
            JumpToLatestButton(action: action)
                .frame(maxWidth: .infinity, maxHeight: .infinity,
                       alignment: .bottomTrailing)
                .padding(.trailing, PageGutter.horizontal + 12)
                .padding(.bottom, max(12, pageHeight - composerTop + 12))
        }
    }
}
