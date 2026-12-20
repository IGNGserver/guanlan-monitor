import SwiftUI

struct ConnectView: View {
    @Environment(Monitor.self) private var monitor
    @Environment(\.horizontalSizeClass) private var size
    @Environment(\.dynamicTypeSize) private var textSize
    @State private var address = HubClient.legacyAddress() ?? ""
    @State private var accessKey = ""
    @State private var remember = true
    @State private var showWidgetTest = false
    @FocusState private var focus: Field?
    private enum Field { case address, key }
    private var destination: String? { try? HubAddress(address).normalized }

    var body: some View {
        NavigationStack {
            HStack(spacing: 0) {
                if size == .regular && !textSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 18) {
                        Image(systemName: "waveform.path.ecg").font(.largeTitle)
                        Text("Guanlan").font(.largeTitle.bold())
                        guidance
                    }
                    .padding()
                    .frame(maxWidth: 295)
                }
                Form {
                    Section {
                        TextField("Hub address", text: $address, prompt: Text("https://hub.example.org"))
                            .textContentType(.URL)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($focus, equals: .address)
                            .submitLabel(.next)
                            .onSubmit { focus = .key }
                            .accessibilityIdentifier("login.address")
                        if let destination {
                            LabeledContent("Connect to", value: destination)
                                .font(.callout)
                                .textSelection(.enabled)
                        } else if !address.isEmpty {
                            Text(HubError.invalidAddress.message).font(.callout)
                        }
                        SecureField("Access key", text: $accessKey)
                            .textContentType(.password)
                            .focused($focus, equals: .key)
                            .submitLabel(.go)
                            .onSubmit { connect() }
                            .accessibilityIdentifier("login.key")
                        Toggle("Remember session", isOn: $remember)
                    } header: {
                        Text("Guanlan Hub")
                    } footer: {
                        Text("Check the address, port and proxy path. The access key is used only to sign in. A remembered session is stored in this device’s Keychain.")
                    }
                    .disabled(monitor.connecting)

                    Section {
                        if let problem = monitor.problem {
                            Label(problem.message, systemImage: "exclamationmark.triangle").font(.callout)
                            if problem == .localNetworkDenied || problem == .timeout {
                                SystemSettingsLink()
                            }
                        }
                        if monitor.problem == .protectedData {
                            Button("Unlock and Retry") { Task { await monitor.restore() } }
                        } else if let retry = monitor.loginRetry {
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                if context.date < retry {
                                    Text("Try again in \(Int(ceil(retry.timeIntervalSince(context.date)))) seconds")
                                } else {
                                    connectButton
                                }
                            }
                        } else {
                            connectButton
                        }
                    }
                    if size != .regular || textSize.isAccessibilitySize {
                        Section { guidance }
                    }
                    #if !APP_ONLY
                    Section {
                        Button("Test Widget Sharing") { showWidgetTest = true }
                    }
                    #endif
                }
                .frame(maxWidth: 540)
                .scrollDismissesKeyboard(.interactively)
            }
            .navigationTitle("Connect to Hub")
            .sheet(isPresented: $showWidgetTest) {
                NavigationStack {
                    Form { SharingDiagnostics() }
                        .navigationTitle("Widget Sharing")
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { showWidgetTest = false }
                            }
                        }
                }
            }
        }
    }

    private var guidance: some View {
        Text("Use your own HTTPS Hub. Allow local network access when connecting to a Hub on your Wi-Fi network. Nothing is scanned.")
            .foregroundStyle(.secondary)
    }

    private var connectButton: some View {
        Button(action: connect) {
            if monitor.connecting {
                ProgressView("Connecting")
            } else {
                Text("Connect").fontWeight(.semibold)
            }
        }
        .disabled(destination == nil || accessKey.isEmpty || monitor.connecting)
        .accessibilityIdentifier("login.connect")
    }

    private func connect() {
        guard let destination, !accessKey.isEmpty, !monitor.connecting, monitor.problem != .protectedData,
              (monitor.loginRetry ?? .distantPast) <= .now else { return }
        focus = nil
        let key = accessKey
        accessKey = ""
        Task { await monitor.connect(address: destination, accessKey: key, remember: remember) }
    }
}

struct SystemSettingsLink: View {
    var body: some View {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            Link("Open System Settings", destination: url)
        }
    }
}
