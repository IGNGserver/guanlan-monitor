import SwiftUI

struct ConnectView: View {
    @Environment(Monitor.self) private var monitor
    @State private var address = HubClient.legacyAddress() ?? ""
    @State private var accessKey = ""
    @State private var remember = true
    @FocusState private var focus: Field?
    private enum Field { case address, key }
    private var destination: String? { try? HubAddress(address).normalized }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ConnectBrandHeader(
                        title: "Guanlan",
                        subtitle: "Monitor your devices from your HTTPS Hub.",
                        symbol: "waveform.path.ecg"
                    )
                }
                .listRowBackground(Color.clear)

                Section {
                    TextField("Hub address", text: $address, prompt: Text("https://hub.example.org"))
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .designTextFieldStyle()
                        .focused($focus, equals: .address)
                        .submitLabel(.next)
                        .onSubmit { focus = .key }
                        .accessibilityIdentifier("login.address")
                    if let destination {
                        Label {
                            Text(verbatim: destination)
                                .font(.callout)
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        } icon: {
                            Image(systemName: "lock.shield.fill")
                                .foregroundStyle(BrandColors.online)
                        }
                    } else if !address.isEmpty {
                        DesignStatusBanner(message: HubError.invalidAddress.message, tone: .error)
                    }
                    SecretField(
                        title: "Access key",
                        text: $accessKey,
                        submitLabel: .go,
                        accessibilityIdentifier: "login.key",
                        onSubmit: connect
                    )
                    .designTextFieldStyle()
                    .focused($focus, equals: .key)
                    Toggle("Remember session", isOn: $remember)
                } header: {
                    Text("Guanlan Hub")
                } footer: {
                    Text("Check the address, port and proxy path. Allow local network access when connecting on Wi-Fi. A remembered session is stored securely on this device.")
                }
                .disabled(monitor.connecting)

                if monitor.bootstrap == .checking || monitor.bootstrap == .pending {
                    ProgressView("Checking session")
                } else if monitor.bootstrap == .delayed {
                    Label("Storage is taking longer than expected. You can keep editing.", systemImage: "clock")
                    if monitor.retryQueued {
                        Text("Retry queued")
                    } else {
                        Button("Retry session check") { Task { await monitor.bootstrapIfNeeded(retry: true) } }
                    }
                }

                if let problem = monitor.problem {
                    Section {
                        DesignStatusBanner(message: problem.message, tone: .error)
                        if problem == .localNetworkDenied || problem == .timeout {
                            SystemSettingsLink()
                        }
                    }
                }

                Section {
                    if monitor.bootstrap == .retry {
                        Button {
                            Task { await monitor.bootstrapIfNeeded(retry: true) }
                        } label: {
                            if monitor.problem == .protectedData { Text("Unlock and Retry") }
                            else { Text("Retry session check") }
                        }
                            .frame(maxWidth: .infinity)
                            .controlSize(.large)
                            .designPrimaryAction()
                    } else if let retry = monitor.loginRetry {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            if context.date < retry {
                                Text("Try again in \(Int(ceil(retry.timeIntervalSince(context.date)))) seconds")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                                    .monospacedDigit()
                            } else {
                                connectButton
                            }
                        }
                    } else {
                        connectButton
                    }
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0))
                .listRowBackground(Color.clear)
            }
            .designFormContainer()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Connect to Hub")
            .navigationBarTitleDisplayMode(.inline)
            .designHaptic(.error, trigger: monitor.problem)
        }
    }

    private var connectButton: some View {
        Button(action: connect) {
            HStack(spacing: 8) {
                if monitor.connecting {
                    ProgressView()
                }
                Text(monitor.connecting ? "Connecting" : "Connect")
                    .fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity)
        }
        .controlSize(.large)
        .designPrimaryAction()
        .disabled(destination == nil || accessKey.isEmpty || monitor.connecting || !monitor.bootstrap.canSubmit)
        .accessibilityIdentifier("login.connect")
    }

    private func connect() {
        guard monitor.bootstrap.canSubmit, let destination, !accessKey.isEmpty, !monitor.connecting, monitor.problem != .protectedData,
              (monitor.loginRetry ?? .distantPast) <= .now else { return }
        focus = nil
        let key = accessKey
        Task {
            await monitor.connect(address: destination, accessKey: key, remember: remember)
            if monitor.session != nil {
                accessKey = ""
            }
        }
    }
}

struct SystemSettingsLink: View {
    var body: some View {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            Link("Open System Settings", destination: url)
        }
    }
}
