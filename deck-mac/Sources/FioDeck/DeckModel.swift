import AppKit
import DeckCore
import Observation

@MainActor @Observable
final class DeckModel {
    enum Link: String { case online, offline, reconnecting = "Reconectando" }

    private let connection = DeckConnection()
    private let keychain = DeckKeychain()
    private var credential: Credential?
    private var maintenance: Task<Void, Never>?
    private var generation = UUID()
    private var sessionEpoch = UUID()
    private var loadingChats = false
    private var refreshAgain = false
    private var fetching: [String: UUID] = [:]
    private var eventsDuringFetch = Set<String>()
    private var previewCache: [String: (activity: Int64, text: String)] = [:]
    private var nextChatCursor: Int64?
    private var attempts: [String: (text: String, id: String)] = [:]
    private var drafts: [String: String] = [:]

    private(set) var link: Link = .offline
    private(set) var bots: [Bot] = []
    private(set) var chats: [Chat] = []
    private(set) var timelines: [String: Timeline] = [:]
    private(set) var selected: Chat?
    private(set) var filter: String?
    private(set) var pairing = false
    private(set) var sending = Set<String>()
    private(set) var creating = false
    private(set) var needsPairing = false
    var error: String?
    var showingPairing = false

    var serverId: String? { credential?.serverId }
    var canLoadMore: Bool { nextChatCursor != nil }
    var timeline: Timeline { selected.flatMap { timelines[$0.id] } ?? Timeline() }
    var isLoadingTimeline: Bool { selected.map { fetching[$0.id] != nil } ?? false }
    var activeTurn: Message? { timeline.turn?.status?.active == true ? timeline.turn : nil }
    var draft: String {
        get { selected.flatMap { drafts[$0.id] } ?? "" }
        set { if let id = selected?.id { drafts[id] = newValue } }
    }

    init() {
        connection.onEvent = { [weak self] event in self?.receive(event) }
        connection.onDisconnect = { [weak self] error in self?.lost(error) }
        do { credential = try keychain.load() } catch { self.error = error.localizedDescription }
        needsPairing = credential == nil
        if credential != nil { reconnect() }
    }

    func bot(_ id: String) -> Bot? { bots.first { $0.id == id } }

    func botStatus(_ id: String) -> String {
        guard link == .online, let bot = bot(id), bot.status != "offline" else { return "offline" }
        if bot.status == "busy" || chats.contains(where: {
            $0.botId == id && timelines[$0.id]?.turn?.status?.active == true
        }) || (selected?.botId == id && activeTurn != nil) { return "busy" }
        return "online"
    }

    func preview(_ chat: Chat) -> String {
        if let preview = previewCache[chat.id], preview.activity == chat.activity { return preview.text }
        return timelines[chat.id]?.preview ?? "New chat"
    }

    private func lost(_ error: any Error) {
        guard credential != nil else { return }
        sessionEpoch = UUID()
        fetching.removeAll()
        eventsDuringFetch.removeAll()
        loadingChats = false
        refreshAgain = false
        if (error as? RPCError)?.code == -32001 {
            maintenance?.cancel()
            connection.close()
            link = .offline
            needsPairing = true
            self.error = "Dispositivo revogado. Gere um novo código de pareamento."
        } else {
            reconnect()
        }
    }

    private func reconnect() {
        guard let credential else { return }
        maintenance?.cancel()
        link = .reconnecting
        maintenance = Task { [weak self] in
            var delay = 1
            while !Task.isCancelled, let self {
                do {
                    try await self.connection.open(credential)
                    guard !Task.isCancelled else { return }
                    self.online()
                    return
                } catch {
                    guard !Task.isCancelled else { return }
                    if (error as? RPCError)?.code == -32001 {
                        self.lost(error)
                        return
                    }
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                    delay = min(delay * 2, 30)
                }
            }
        }
    }

    private func online() {
        maintenance?.cancel()
        link = .online
        needsPairing = false
        maintenance = Task { [weak self] in
            while !Task.isCancelled, let self {
                await self.refresh()
                if let selected = self.selected { await self.load(selected) }
                do { try await Task.sleep(for: .seconds(20)) } catch { return }
            }
        }
    }

    func pair(url: String, code: String, label: String) async {
        guard !pairing else { return }
        do {
            let request = try Pairing(url: url, code: code, label: label)
            pairing = true
            defer { pairing = false }
            let candidate = DeckConnection()
            let newCredential = try await candidate.pair(request)
            candidate.close()
            try keychain.save(newCredential)
            clearSession()
            credential = newCredential
            needsPairing = false
            error = nil
            showingPairing = false
            reconnect()
        } catch { self.error = error.localizedDescription }
    }

    func unpair() {
        do {
            try keychain.remove()
            clearSession()
            credential = nil
            link = .offline
            needsPairing = true
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func clearSession() {
        maintenance?.cancel()
        generation = UUID()
        sessionEpoch = UUID()
        connection.close()
        selected = nil
        bots = []
        chats = []
        timelines = [:]
        filter = nil
        nextChatCursor = nil
        previewCache = [:]
        attempts = [:]
        drafts = [:]
        sending = []
        fetching = [:]
        eventsDuringFetch = []
        creating = false
        loadingChats = false
        refreshAgain = false
    }

    func setFilter(_ id: String?) {
        filter = id
        chats = []
        nextChatCursor = nil
        Task { await refreshChats() }
    }

    func refresh() async {
        guard link == .online else { return }
        let epoch = sessionEpoch
        do {
            let items = try await connection.bots()
            guard epoch == sessionEpoch else { return }
            bots = items
            await refreshChats()
        } catch { report(error, epoch: epoch) }
    }

    func refreshChats() async {
        guard link == .online else { return }
        if loadingChats {
            refreshAgain = true
            return
        }
        await fetchChats(cursor: nil)
    }

    func moreChats() async {
        guard link == .online, !loadingChats, let nextChatCursor else { return }
        await fetchChats(cursor: nextChatCursor)
    }

    private func fetchChats(cursor: Int64?) async {
        let requestedFilter = filter
        let epoch = sessionEpoch
        loadingChats = true
        defer {
            if epoch == sessionEpoch {
                loadingChats = false
                if refreshAgain {
                    refreshAgain = false
                    Task { await refreshChats() }
                }
            }
        }
        do {
            let page = try await connection.chats(botId: requestedFilter, cursor: cursor)
            guard epoch == sessionEpoch, requestedFilter == filter else { return }
            if cursor == nil {
                let oldest = page.items.last?.activity ?? .max
                let tail = page.nextCursor == nil ? [] : chats.filter { $0.activity < oldest }
                let refreshed = Set(page.items.map(\.id))
                chats = page.items + tail.filter { !refreshed.contains($0.id) }
                nextChatCursor = tail.isEmpty ? page.nextCursor : nextChatCursor
            } else {
                let known = Set(chats.map(\.id))
                chats += page.items.filter { !known.contains($0.id) }
                nextChatCursor = page.nextCursor
            }
        } catch { report(error, epoch: epoch) }
    }

    func loadPreview(_ chat: Chat) async {
        guard link == .online, previewCache[chat.id]?.activity != chat.activity else { return }
        let epoch = sessionEpoch
        // Offset row requests so a newly visible page doesn't burst above relay limits.
        if let index = chats.firstIndex(where: { $0.id == chat.id }) {
            do { try await Task.sleep(for: .milliseconds((index % 20) * 125)) } catch { return }
        }
        guard epoch == sessionEpoch, previewCache[chat.id]?.activity != chat.activity else { return }
        do {
            let page = try await connection.messages(chatId: chat.id)
            guard epoch == sessionEpoch, chats.contains(where: { $0.id == chat.id && $0.activity == chat.activity })
            else { return }
            let last = page.items.last
            let text = (last?.turnId == page.turn?.seq ? last?.text : nil) ?? page.turn?.text ?? "New chat"
            previewCache[chat.id] = (chat.activity, text)
            if let turn = page.turn { timelines[chat.id, default: Timeline()].add(turn) }
        } catch {
            if (error as? RPCError)?.code == -32001 { report(error, epoch: epoch) }
        }
    }

    func create(_ bot: Bot) async {
        guard !creating else { return }
        let generation = generation
        creating = true
        defer { if generation == self.generation { creating = false } }
        let epoch = sessionEpoch
        do {
            let chat = try await connection.create(botId: bot.id)
            guard epoch == sessionEpoch else { return }
            open(chat)
            await refreshChats()
        } catch { report(error, epoch: epoch) }
    }

    func open(_ chat: Chat) {
        selected = chat
        Task { await load(chat) }
    }

    func back() {
        selected = nil
        error = nil
        Task { await refreshChats() }
    }

    private func load(_ chat: Chat) async {
        guard link == .online, fetching[chat.id] == nil else { return }
        let epoch = sessionEpoch
        fetching[chat.id] = epoch
        defer {
            if fetching[chat.id] == epoch {
                fetching.removeValue(forKey: chat.id)
                if eventsDuringFetch.remove(chat.id) != nil, selected?.id == chat.id {
                    Task { await load(chat) }
                }
            }
        }
        var cursor = timelines[chat.id]?.cursor
        do {
            repeat {
                let version = timelines[chat.id]?.approvalVersion ?? 0
                let page = try await connection.messages(chatId: chat.id, after: cursor)
                guard epoch == sessionEpoch else { return }
                timelines[chat.id, default: Timeline()].reconcile(page, approvalVersion: version)
                for message in page.items { matchAttempt(message) }
                if let turn = page.turn { matchAttempt(turn) }
                cursor = page.nextCursor
                if cursor != nil { try await Task.sleep(for: .milliseconds(125)) }
            } while cursor != nil && selected?.id == chat.id
        } catch { report(error, epoch: epoch) }
    }

    func send() async {
        guard let id = selected?.id, link == .online, activeTurn == nil, !sending.contains(id) else { return }
        let text = draft
        let attempt = attempts[id]?.text == text ? attempts[id]!.id : UUID().uuidString
        attempts[id] = (text, attempt)
        let generation = generation
        let epoch = sessionEpoch
        sending.insert(id)
        defer { if generation == self.generation { sending.remove(id) } }
        do {
            let message = try await connection.send(chatId: id, clientMessageId: attempt, text: text)
            guard epoch == sessionEpoch else { return }
            receive(.message(message))
            if drafts[id] == text { drafts[id] = "" }
            attempts.removeValue(forKey: id)
        } catch { report(error, epoch: epoch) }
    }

    func cancel() async {
        guard let turn = activeTurn else { return }
        let epoch = sessionEpoch
        do {
            if try await !connection.cancel(chatId: turn.chatId, turnId: turn.seq),
               let chat = selected, chat.id == turn.chatId { await load(chat) }
        } catch { report(error, epoch: epoch) }
    }

    func respond(_ approval: Approval, option: String?) async {
        let epoch = sessionEpoch
        do {
            let accepted = try await connection.respond(chatId: approval.chatId, approvalId: approval.id, optionId: option)
            guard epoch == sessionEpoch else { return }
            if accepted { receive(.resolved(chatId: approval.chatId, approvalId: approval.id)) }
            else if let selected, selected.id == approval.chatId { await load(selected) }
        } catch { report(error, epoch: epoch) }
    }

    private func receive(_ event: DeckEvent) {
        switch event {
        case .message(let message):
            timelines[message.chatId, default: Timeline()].add(message)
            matchAttempt(message)
            if let selected, selected.id == message.chatId {
                if fetching[selected.id] != nil { eventsDuringFetch.insert(selected.id) }
                else { Task { await load(selected) } }
            }
            Task { await refreshChats() }
        case let .turn(chatId, turnId, status):
            timelines[chatId, default: Timeline()].setStatus(status, for: turnId)
        case .approval(let approval):
            timelines[approval.chatId, default: Timeline()].request(approval)
        case let .resolved(chatId, approvalId):
            timelines[chatId, default: Timeline()].resolve(approvalId)
        }
    }

    private func matchAttempt(_ message: Message) {
        guard let attempt = attempts[message.chatId], attempt.id == message.clientMessageId else { return }
        if drafts[message.chatId] == attempt.text { drafts[message.chatId] = "" }
        attempts.removeValue(forKey: message.chatId)
    }

    private func report(_ error: any Error, epoch: UUID) {
        guard epoch == sessionEpoch, !(error is CancellationError) else { return }
        if (error as? RPCError)?.code == -32001 { lost(error) }
        else { self.error = error.localizedDescription }
    }
}
