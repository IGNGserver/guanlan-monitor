import SwiftUI

struct ConnectView: View {
    @Environment(Monitor.self) private var monitor
    @Environment(\.scenePhase) private var phase
    @State private var formVisible = false
    @State private var restoreStarted = ContinuousClock.now
    @State private var login: Task<Void, Never>?
    @State private var address = HubClient.legacyAddress() ?? ""
    @State private var accessKey = ""
    @State private var remember = true
    @State private var showingSettings = false
    @State private var revealed = false
    @State private var validateAddress = false
    @FocusState private var focus: Field?
    private enum Field { case address, key }
    private var destination: String? { try? HubAddress(address).normalized }
    private var addressError: Bool { validateAddress && !address.isEmpty && destination == nil }

    private var restoring: Bool { monitor.bootstrap == .checking || monitor.bootstrap == .pending }
    private var showFields: Bool { formVisible || !restoring }

    var body: some View {
        NavigationStack {
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        ConnectBrandHeader(
                            title: "Guanlan",
                            subtitle: "Monitor your devices from your HTTPS Hub.",
                            symbol: "waveform.path.ecg"
                        )
                        if showFields {
                            fields
                            Text("Check the address, port and proxy path. Allow local network access when connecting on Wi-Fi. A remembered session is stored securely on this device.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                            connectionStatus
                        }
                    }
                    .frame(maxWidth: 580)
                    .padding(20)
                    .frame(maxWidth: .infinity)
                }
                .onChange(of: focus) { previous, current in
                    if previous == .address { validateAddress = true }
                    if current == .key { scroll.scrollTo(Field.key, anchor: .center) }
                }
                .onChange(of: monitor.problem) { _, error in
                    if error != nil { scroll.scrollTo("status", anchor: .bottom) }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Group {
                    if showFields { submission }
                }
                    .frame(maxWidth: 580, minHeight: 50)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity)
                    .background(BrandColors.canvas, ignoresSafeAreaEdges: [])
            }
            .background(BrandColors.canvas)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        revealed = false
                        focus = nil
                        showingSettings = true
                    } label: {
                        Label("Settings", systemImage: "gearshape")
                    }
                    .accessibilityLabel("Settings")
                }
            }
            .sheet(isPresented: $showingSettings) { SettingsView(localOnly: true) }
            .toolbarBackground(BrandColors.canvas, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .navigationTitle("Connect to Hub")
            .navigationBarTitleDisplayMode(.inline)
            .designHaptic(.error, trigger: monitor.problem)
            .onChange(of: phase) { _, new in
                if new != .active {
                    revealed = false
                    login?.cancel()
                }
            }
            .task(id: restoring) {
                if restoring {
                    restoreStarted = .now
                    do { try await Task.sleep(for: LoadingPresentation.delay) } catch { return }
                }
                formVisible = true
            }
            .onDisappear {
                revealed = false
                login?.cancel()
            }
        }
    }

    private var fields: some View {
        MonitorSurface(focused: focus != nil, inset: 0) {
            VStack(alignment: .leading, spacing: 0) {
                ConnectionField(title: "Hub address", symbol: "network", focused: focus == .address) {
                    TextField("Hub address", text: $address, prompt: Text(verbatim: "https://hub.example.org").foregroundColor(Color("TextTertiary")))
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .focused($focus, equals: .address)
                        .submitLabel(.next)
                        .onChange(of: address) { validateAddress = false }
                        .onSubmit {
                            validateAddress = true
                            focus = destination == nil ? .address : .key
                        }
                        .accessibilityIdentifier("login.address")
                }
                if addressError {
                    DesignStatusBanner(message: HubError.invalidAddress.message)
                        .accessibilityIdentifier("login.address.error")
                        .padding(.bottom, 10)
                } else if let destination, focus != .address {
                    Label {
                        Text(verbatim: destination).foregroundStyle(.secondary)
                    } icon: {
                        Image(systemName: "lock.shield.fill").foregroundStyle(BrandColors.online)
                    }
                    .font(.footnote)
                    .padding(.bottom, 10)
                }
                Divider()
                ConnectionField(title: "Access key", symbol: "key", focused: focus == .key) {
                    HStack {
                        Group {
                            let prompt = Text("Enter access key").foregroundColor(Color("TextTertiary"))
                            if revealed { TextField("Access key", text: $accessKey, prompt: prompt) }
                            else { SecureField("Access key", text: $accessKey, prompt: prompt) }
                        }
                        .privacySensitive()
                        .textContentType(.password)
                        .focused($focus, equals: .key)
                        .submitLabel(.go)
                        .onSubmit(connect)
                        .accessibilityIdentifier("login.key")
                        Button {
                            let restore = focus == .key
                            revealed.toggle()
                            if restore {
                                Task { @MainActor in
                                    await Task.yield()
                                    focus = .key
                                }
                            }
                        } label: {
                            Image(systemName: revealed ? "eye.slash" : "eye")
                                .foregroundStyle(.secondary)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(revealed ? Text("Hide password") : Text("Show password"))
                        .accessibilityIdentifier("login.key.visibility")
                    }
                }
                .id(Field.key)
                Divider()
                Toggle("Remember session", isOn: $remember)
                    .padding(.vertical, 14)
                    .accessibilityIdentifier("login.remember")
            }
            .padding(.horizontal, 18)
        }
        .disabled(monitor.connecting)
    }

    private var connectionStatus: some View {
        VStack(alignment: .leading, spacing: 10) {
            if monitor.bootstrap == .delayed {
                Label("Storage is taking longer than expected. You can keep editing.", systemImage: "clock")
                if monitor.retryQueued {
                    Text("Retry queued")
                } else {
                    Button("Retry session check") { Task { await monitor.bootstrapIfNeeded(retry: true) } }
                        .designSecondaryAction()
                }
            }
            if let problem = monitor.problem {
                DesignStatusBanner(message: problem.message)
                    .accessibilityIdentifier("login.connection.error")
                if problem == .localNetworkDenied || problem == .timeout {
                    SystemSettingsLink()
                }
            }
        }
        .id("status")
    }

    @ViewBuilder private var submission: some View {
        if monitor.bootstrap == .retry {
            Button {
                Task { await monitor.bootstrapIfNeeded(retry: true) }
            } label: {
                if monitor.problem == .protectedData { Text("Unlock and Retry") }
                else { Text("Retry session check") }
            }
                .frame(maxWidth: .infinity, minHeight: 50)
                .controlSize(.large)
                .designPrimaryAction()
                .accessibilityIdentifier("login.retry")
        } else if let retry = monitor.loginRetry {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                if context.date < retry {
                    Text("Try again in \(Int(ceil(retry.timeIntervalSince(context.date)))) seconds")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .accessibilityLabel("Retry later")
                } else {
                    connectButton
                }
            }
        } else {
            connectButton
        }
    }

    private var connectButton: some View {
        Button(action: connect) {
            HStack(spacing: 8) {
                ProgressSlot(busy: monitor.connecting || restoring, started: restoring ? restoreStarted : nil)
                Text(restoring ? "Checking session" : (monitor.connecting ? "Connecting" : "Connect"))
                    .fontWeight(.semibold)
                Color.clear.frame(width: 22, height: 22)
            }
            .frame(maxWidth: .infinity)
        }
        .controlSize(.large)
        .designPrimaryAction()
        .disabled(destination == nil || accessKey.isEmpty || monitor.connecting || !monitor.bootstrap.canSubmit)
        .accessibilityIdentifier("login.connect")
    }

    private func connect() {
        validateAddress = true
        revealed = false
        guard phase == .active, login == nil, monitor.bootstrap.canSubmit, let destination, !accessKey.isEmpty, !monitor.connecting, monitor.problem != .protectedData,
              (monitor.loginRetry ?? .distantPast) <= .now else { return }
        focus = nil
        let key = accessKey
        login = Task {
            defer { login = nil }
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
