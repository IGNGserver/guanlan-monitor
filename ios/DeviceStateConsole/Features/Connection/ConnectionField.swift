import SwiftUI

struct ConnectionField<Content: View>: View {
    let title: LocalizedStringKey
    let symbol: String
    let focused: Bool
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Label(title, systemImage: symbol)
                .font(.subheadline.weight(focused ? .bold : .medium))
                .foregroundStyle(focused ? Color.primary : Color.secondary, BrandColors.focus)
                .accessibilityHidden(true)
            content()
                .textFieldStyle(.plain)
                .font(.body)
                .frame(minHeight: 44)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        }
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }
}
