import DeckCore
import SwiftUI

struct DeckView: View {
    @Bindable var model: DeckModel
    let dismiss: () -> Void
    let resize: (CGFloat) -> Void
    @State private var relay = ""
    @State private var code = ""
    @State private var label = Host.current().localizedName ?? "Mac"
    @State private var hiddenBots = Set<String>()
    @State private var answering: Int64?
    @State private var composerFocused = false

    private let rim = Color.white.opacity(0.12)
    private let surface = Color.white.opacity(0.07)
    private let accent = Color(red: 0.25, green: 0.49, blue: 1)

    private var panelHeight: CGFloat {
        if model.showingPairing || model.needsPairing { return 370 }
        return model.selected == nil ? 410 : 560
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            if let error = model.error {
                HStack(alignment: .top) {
                    Text(error).font(.caption)
                    Spacer(minLength: 8)
                    iconButton("xmark", "Dispensar aviso") { model.error = nil }
                }
                .padding(10)
                .background(.orange.opacity(0.14))
                .accessibilityElement(children: .combine)
            }
            if model.showingPairing || model.needsPairing {
                pairForm
            } else if let chat = model.selected {
                conversation(chat).id(chat.id)
            } else {
                home
            }
        }
        .frame(width: 360, height: panelHeight)
        .background {
            ZStack {
                Rectangle().fill(.ultraThinMaterial)
                Color(red: 0.08, green: 0.08, blue: 0.105).opacity(0.76)
            }
        }
        .clipShape(.rect(cornerRadius: 22))
        .overlay { RoundedRectangle(cornerRadius: 22).strokeBorder(rim).allowsHitTesting(false) }
        .environment(\.colorScheme, .dark)
        .onChange(of: panelHeight, initial: true) { _, height in resize(height) }
    }

    private var header: some View {
        HStack(spacing: 9) {
            if model.selected != nil && !model.showingPairing {
                Button(action: model.back) {
                    Label("Deck", systemImage: "chevron.left").font(.caption.bold())
                }.buttonStyle(.plain)
            } else {
                Image(systemName: "rectangle.stack.fill").foregroundStyle(accent)
                Text("Fio Deck").font(.system(size: 14, weight: .semibold))
            }
            Spacer()
            let color: Color = model.link == .online ? .green : model.link == .reconnecting ? .orange : .gray
            HStack(spacing: 5) {
                Circle().fill(color).frame(width: 6, height: 6)
                Text([model.serverId, model.link.rawValue].compactMap { $0 }.joined(separator: " · "))
                    .lineLimit(1)
            }
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8).padding(.vertical, 4)
            .foregroundStyle(color)
            .background(color.opacity(0.13), in: Capsule())
            Menu {
                Button("Parear servidor…") { model.showingPairing = true }
                if !hiddenBots.isEmpty { Button("Mostrar todos os ícones") { hiddenBots.removeAll() } }
                if model.serverId != nil {
                    Button("Esquecer pareamento", role: .destructive, action: model.unpair)
                        .disabled(model.pairing)
                }
                Divider()
                Text("Atalho global: clique direito na barra de menus")
            } label: {
                Image(systemName: "gearshape").frame(width: 17)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .accessibilityLabel("Configurações")
            iconButton("xmark", "Fechar painel", action: dismiss)
        }
        .padding(.horizontal, 15)
        .frame(height: 46)
    }

    private var home: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                ScrollView(.horizontal) {
                    HStack(spacing: 12) {
                        ForEach(model.bots.filter { !hiddenBots.contains($0.id) }) { bot in
                            Button { model.setFilter(model.filter == bot.id ? nil : bot.id) } label: {
                                VStack(spacing: 6) {
                                    avatar(bot, size: 47, status: true)
                                        .overlay {
                                            RoundedRectangle(cornerRadius: 13)
                                                .strokeBorder(accent, lineWidth: model.filter == bot.id ? 2 : 0)
                                        }
                                    Text(bot.label).font(.caption2.weight(.semibold))
                                        .lineLimit(1).frame(width: 51)
                                }
                            }
                            .buttonStyle(.plain)
                            .help("\(bot.label) · \(harness(bot) ?? "Harness não informado") · \(model.botStatus(bot.id))")
                            .contextMenu {
                                Button("New chat") { Task { await model.create(bot) } }
                                    .disabled(model.link != .online || model.creating)
                                Button("Filtrar conversas") { model.setFilter(bot.id) }
                                Divider()
                                Text("\(harness(bot) ?? "Harness não informado") · \(model.botStatus(bot.id))")
                                Button("Ocultar ícone") { hiddenBots.insert(bot.id) }
                            }
                        }
                    }.padding(3)
                }
                .scrollIndicators(.hidden)
                Menu {
                    Menu("New chat") {
                        ForEach(model.bots) { bot in
                            Button(bot.label) { Task { await model.create(bot) } }
                        }
                    }.disabled(model.link != .online || model.bots.isEmpty || model.creating)
                    Button("Parear servidor…") { model.showingPairing = true }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 17, weight: .medium))
                        .frame(width: 36, height: 36)
                        .overlay { RoundedRectangle(cornerRadius: 11).strokeBorder(rim, style: StrokeStyle(lineWidth: 1, dash: [3, 2])) }
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                .accessibilityLabel("Novo chat ou parear servidor")
            }
            .padding(.horizontal, 13)
            .frame(height: 83)
            Divider()
            HStack {
                Menu {
                    Button("All bots") { model.setFilter(nil) }
                    ForEach(model.bots) { bot in
                        Button(bot.label) { model.setFilter(bot.id) }
                    }
                } label: {
                    Text(model.filter.flatMap { model.bot($0)?.label } ?? "All bots")
                        .font(.caption.weight(.semibold))
                }.menuStyle(.borderlessButton).fixedSize()
                Spacer()
                Text("Conversas recentes").font(.caption2).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 16)
            .frame(height: 38)
            Divider()
            if model.chats.isEmpty {
                ContentUnavailableView("Nenhuma conversa", systemImage: "bubble.left.and.bubble.right",
                                       description: Text(model.link == .online ? "Use + para iniciar um chat." : "Aguardando o relay."))
            } else {
                recentChats
            }
        }
    }

    private var sortedDays: [(key: Date, value: [Chat])] {
        Dictionary(grouping: model.chats, by: { Calendar.current.startOfDay(for: $0.updated) })
            .sorted { $0.key > $1.key }
    }

    private var recentChats: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 4) {
                ForEach(sortedDays, id: \.key) { day in
                    Text(dayName(day.key)).font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary).padding(.horizontal, 7).padding(.top, 6)
                    ForEach(day.value) { chat in
                        Button { model.open(chat) } label: {
                            HStack(spacing: 9) {
                                avatar(model.bot(chat.botId), size: 27)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(model.preview(chat)).font(.system(size: 13, weight: .semibold)).lineLimit(1)
                                    Text([model.bot(chat.botId)?.label ?? chat.botId, harness(model.bot(chat.botId))]
                                        .compactMap { $0 }.joined(separator: " · "))
                                        .font(.caption2).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Text(chat.updated, style: .relative)
                                    .lineLimit(1).font(.caption2).foregroundStyle(.secondary)
                            }.padding(7).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .task(id: "\(chat.activity)-\(model.link.rawValue)") { await model.loadPreview(chat) }
                    }
                }
                if model.canLoadMore {
                    Button("Mais conversas") { Task { await model.moreChats() } }
                        .buttonStyle(.plain).foregroundStyle(accent).padding(8)
                }
            }.padding(.horizontal, 9).padding(.vertical, 5)
        }
    }

    private func conversation(_ chat: Chat) -> some View {
        let bot = model.bot(chat.botId)
        return VStack(spacing: 0) {
            HStack(spacing: 9) {
                avatar(bot, size: 33, status: true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(bot?.label ?? chat.botId).font(.system(size: 14, weight: .semibold))
                    Text([harness(bot), model.timeline.turn?.status.map(turnLabel)]
                        .compactMap { $0 }.joined(separator: " · "))
                        .font(.caption2).foregroundStyle(.secondary)
                }
                Spacer()
                if model.activeTurn != nil {
                    Button("Cancel") { Task { await model.cancel() } }.tint(.orange)
                        .disabled(model.link != .online)
                }
            }.padding(.horizontal, 15).frame(height: 54)
            Divider()
            if model.timeline.items.isEmpty && model.timeline.approval == nil {
                Spacer()
                if model.isLoadingTimeline { ProgressView().controlSize(.small) }
                else {
                    VStack(spacing: 9) {
                        avatar(bot, size: 54)
                        Text("New chat").font(.title2.weight(.bold))
                        Text(model.link == .online ? "Conectado ao servidor fio via WSS" : "Aguardando o relay")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
            } else {
                timeline
            }
            composer
        }
    }

    private var timeline: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(model.timeline.items) { message in
                        let user = message.role == .user
                        HStack {
                            if user { Spacer(minLength: 40) }
                            Text(message.text)
                                .font(.system(size: 13)).textSelection(.enabled)
                                .padding(.horizontal, 12).padding(.vertical, 8)
                                .background(user ? accent.opacity(0.78) : surface,
                                            in: RoundedRectangle(cornerRadius: 14))
                            if !user { Spacer(minLength: 40) }
                        }
                    }
                    if let turn = model.activeTurn {
                        HStack(spacing: 7) {
                            ProgressView().controlSize(.mini)
                            Text(turn.status == .queued ? "Na fila…" : "Processando…")
                        }.font(.caption).foregroundStyle(.secondary)
                    }
                    if let approval = model.timeline.approval { approvalCard(approval) }
                    Color.clear.frame(height: 1).id("end")
                }.padding(14)
            }
            .onChange(of: model.timeline.items.last?.seq, initial: true) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
            .onChange(of: model.timeline.approval?.id) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
        }
    }

    private func approvalCard(_ approval: Approval) -> some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let expired = context.date >= approval.expiry
            VStack(alignment: .leading, spacing: 9) {
                Label("Aprovação necessária", systemImage: "hand.raised.fill")
                    .font(.caption.bold()).foregroundStyle(.orange)
                Text(approval.title).font(.system(size: 13))
                if expired {
                    Text("Solicitação expirada").font(.caption).foregroundStyle(.secondary)
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack { approvalOptions(approval) }
                        VStack(alignment: .leading) { approvalOptions(approval) }
                    }
                }
            }
            .padding(11).frame(maxWidth: .infinity, alignment: .leading)
            .background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 13))
            .overlay { RoundedRectangle(cornerRadius: 13).strokeBorder(.orange.opacity(0.25)) }
        }
    }

    @ViewBuilder private func approvalOptions(_ approval: Approval) -> some View {
        ForEach(approval.options) { option in
            approvalButton(option.name, approval, option.id)
                .tint(option.kind.hasPrefix("allow") ? accent : .orange)
        }
        approvalButton("Dispensar", approval, nil)
    }

    private func approvalButton(_ title: String, _ approval: Approval, _ option: String?) -> some View {
        Button(title) {
            Task {
                answering = approval.id
                defer { answering = nil }
                await model.respond(approval, option: option)
            }
        }.font(.caption).disabled(answering == approval.id || model.link != .online)
    }

    private var canSend: Bool {
        model.link == .online && model.activeTurn == nil && model.selected.map { !model.sending.contains($0.id) } == true
            && !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            ZStack(alignment: .topLeading) {
                if model.draft.isEmpty {
                    Text("Enviar mensagem...").font(.system(size: 13)).foregroundStyle(.secondary)
                        .padding(.top, 1).allowsHitTesting(false).accessibilityHidden(true)
                }
                ComposerEditor(text: $model.draft, send: {
                    if canSend { Task { await model.send() } }
                }, focus: { focused in composerFocused = focused })
            }.padding(.vertical, 7)
            Button {
                Task { await model.send() }
            } label: {
                Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold))
                    .frame(width: 30, height: 30)
                    .background(canSend ? accent : surface, in: Circle())
            }
            .buttonStyle(.plain).disabled(!canSend).accessibilityLabel("Enviar mensagem")
        }
        .padding(.leading, 12).padding(.trailing, 6).padding(.vertical, 5)
        .background(surface, in: RoundedRectangle(cornerRadius: 15))
        .overlay { RoundedRectangle(cornerRadius: 15).strokeBorder(composerFocused ? accent : rim).allowsHitTesting(false) }
        .padding(13)
    }

    private var pairForm: some View {
        VStack(alignment: .leading, spacing: 11) {
            Text("Parear servidor").font(.title2.bold())
            Text("No fio setup, abra Deck → Parear Mac e cole o código de uso único aqui.")
                .font(.callout).foregroundStyle(.secondary)
            TextField("wss://relay.exemplo.com", text: $relay)
                .accessibilityLabel("URL do relay WSS")
            SecureField("servidor.código", text: $code).accessibilityLabel("Código de pareamento")
            TextField("Nome deste Mac", text: $label)
            HStack {
                if model.showingPairing && !model.needsPairing {
                    Button("Voltar") { model.showingPairing = false; model.error = nil; code = "" }
                }
                Spacer()
                if model.pairing { ProgressView().controlSize(.small) }
                Button("Parear") {
                    Task {
                        await model.pair(url: relay, code: code, label: label)
                        if !model.showingPairing && !model.needsPairing { code = "" }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.pairing || relay.isEmpty || code.isEmpty || label.isEmpty)
            }
        }.textFieldStyle(.roundedBorder).padding(18).frame(maxHeight: .infinity, alignment: .top)
    }

    private func avatar(_ bot: Bot?, size: CGFloat, status: Bool = false) -> some View {
        let brand = harness(bot)
        let color: Color = switch brand {
        case "Claude": Color(red: 0.86, green: 0.36, blue: 0.20)
        case "Codex": Color(red: 0.86, green: 0.87, blue: 0.91)
        case "OpenCode": Color(red: 0.21, green: 0.26, blue: 0.34)
        case "Antigravity": Color(red: 0.26, green: 0.43, blue: 0.94)
        case "Pi": Color(red: 0.39, green: 0.32, blue: 0.69)
        default: Color(red: 0.33, green: 0.34, blue: 0.47)
        }
        let symbol: String? = switch brand {
        case "Claude": "asterisk"
        case "Codex": "chevron.left.forwardslash.chevron.right"
        case "OpenCode": "terminal"
        case "Antigravity": "sparkles"
        case "Pi": "function"
        default: nil
        }
        return ZStack(alignment: .bottomTrailing) {
            RoundedRectangle(cornerRadius: size * 0.27)
                .fill(.linearGradient(colors: [color, color.opacity(0.78)], startPoint: .topLeading, endPoint: .bottomTrailing))
                .overlay {
                    Group {
                        if let symbol { Image(systemName: symbol) }
                        else { Text(bot?.label.prefix(1).uppercased() ?? "·") }
                    }.font(.system(size: size * 0.39, weight: .semibold))
                        .foregroundStyle(brand == "Codex" ? Color.black : Color.white)
                }
            if status, let bot {
                let state = model.botStatus(bot.id)
                Circle().fill(state == "online" ? .green : state == "busy" ? .orange : .gray)
                    .frame(width: 11, height: 11)
                    .overlay { Circle().strokeBorder(Color(white: 0.13), lineWidth: 1.6) }
                    .offset(x: 2, y: 2)
            }
        }.frame(width: size, height: size).accessibilityHidden(true)
    }

    private func harness(_ bot: Bot?) -> String? {
        guard let bot else { return nil }
        let hint = (bot.harness ?? "\(bot.id) \(bot.label)").lowercased()
        for (names, name) in [(["claude"], "Claude"), (["codex"], "Codex"), (["opencode"], "OpenCode"),
                              (["antigravity", "agy"], "Antigravity"), (["pi"], "Pi")] {
            if names.contains(where: { hint.split(whereSeparator: { !$0.isLetter }).contains(Substring($0)) }) { return name }
        }
        return bot.harness
    }

    private func dayName(_ day: Date) -> String {
        if Calendar.current.isDateInToday(day) { return "Hoje" }
        if Calendar.current.isDateInYesterday(day) { return "Ontem" }
        return day.formatted(.dateTime.day().month().year())
    }

    private func turnLabel(_ status: TurnStatus) -> String {
        switch status {
        case .queued: "Na fila"
        case .running: "Processando"
        case .completed: "Concluído"
        case .failed: "Falhou"
        case .cancelled: "Cancelado"
        case .interrupted: "Interrompido"
        }
    }

    private func iconButton(_ icon: String, _ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 11, weight: .semibold)).frame(width: 20, height: 22)
        }.buttonStyle(.plain).foregroundStyle(.secondary).help(label).accessibilityLabel(label)
    }
}
