import Foundation

enum Wire {
    struct Frame: Decodable {
        let jsonrpc: String
        let id: String?
        let method: String?
        let error: RPCError?
    }

    static func request(id: String, method: String, params: [String: Any]) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: [
            "jsonrpc": "2.0", "id": id, "method": method, "params": params,
        ])
        guard data.count <= 32_768 else { throw DeckError.frameTooLarge }
        return String(decoding: data, as: UTF8.self)
    }

    static func payload(_ data: Data, key: String) throws -> Data {
        guard let frame = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let value = frame[key]
        else { throw DeckError.invalidResponse }
        return try JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed)
    }
}

@MainActor public final class DeckConnection {
    private struct Pending {
        let reply: CheckedContinuation<Data, any Error>
        let timer: Task<Void, Never>
    }

    private struct Device: Decodable { let id: String; let label: String; let createdAt: Int64 }
    private struct PairResult: Decodable { let device: Device; let token: String }
    private struct OpenResult: Decodable { let device: Device }
    private struct BotsResult: Decodable { let items: [Bot] }
    private struct ChatResult: Decodable { let chat: Chat }
    private struct SendResult: Decodable { let message: Message; let duplicate: Bool }
    private struct CancelResult: Decodable { let cancelled: Bool }
    private struct ApprovalResult: Decodable { let accepted: Bool }

    private let session = URLSession(configuration: .ephemeral)
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var pending: [String: Pending] = [:]
    private var token: String?

    public var onEvent: ((DeckEvent) -> Void)?
    public var onDisconnect: ((any Error) -> Void)?

    public init() {}

    public func close() {
        reset(DeckError.disconnected)
    }

    private func reset(_ error: any Error) {
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        reader?.cancel()
        reader = nil
        token = nil
        let requests = pending
        pending.removeAll()
        for request in requests.values {
            request.timer.cancel()
            request.reply.resume(throwing: error)
        }
    }

    private func failed(_ socket: URLSessionWebSocketTask, _ error: any Error) {
        guard self.socket === socket else { return }
        let wasOpen = token != nil
        reset(error)
        if wasOpen { onDisconnect?(error) }
    }

    private func connect(_ url: URL) -> URLSessionWebSocketTask {
        close()
        let socket = session.webSocketTask(with: url)
        socket.maximumMessageSize = 2 * 1024 * 1024
        self.socket = socket
        socket.resume()
        reader = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    guard self?.socket === socket else { return }
                    guard case .string(let text) = message else { throw DeckError.invalidResponse }
                    try self?.receive(Data(text.utf8))
                }
            } catch {
                self?.failed(socket, error)
            }
        }
        return socket
    }

    private func receive(_ data: Data) throws {
        let frame = try JSONDecoder().decode(Wire.Frame.self, from: data)
        guard frame.jsonrpc == "2.0" else { throw DeckError.invalidResponse }
        if let id = frame.id, let request = pending.removeValue(forKey: id) {
            request.timer.cancel()
            if let error = frame.error {
                request.reply.resume(throwing: error)
            } else {
                do { request.reply.resume(returning: try Wire.payload(data, key: "result")) }
                catch { request.reply.resume(throwing: error) }
            }
        } else if frame.id == nil, let method = frame.method,
                  let event = try DeckEvent.decode(method: method, data: Wire.payload(data, key: "params")) {
            onEvent?(event)
        }
    }

    private func request<T: Decodable>(_ method: String, _ params: [String: Any], timeout: Duration = .seconds(15)) async throws -> T {
        guard let socket else { throw DeckError.disconnected }
        let id = UUID().uuidString
        let frame = try Wire.request(id: id, method: method, params: params)
        let data: Data = try await withCheckedThrowingContinuation { reply in
            let timer = Task { [weak self] in
                do { try await Task.sleep(for: timeout) } catch { return }
                self?.pending.removeValue(forKey: id)?.reply.resume(throwing: DeckError.timedOut)
            }
            pending[id] = Pending(reply: reply, timer: timer)
            Task {
                do { try await socket.send(.string(frame)) }
                catch { failed(socket, error) }
            }
        }
        guard self.socket === socket else { throw DeckError.disconnected }
        return try JSONDecoder().decode(T.self, from: data)
    }

    public func pair(_ pairing: Pairing) async throws -> Credential {
        let socket = connect(pairing.url)
        do {
            let result: PairResult = try await request("session.pair", [
                "serverId": pairing.serverId, "code": pairing.code, "label": pairing.label,
            ])
            token = result.token
            return Credential(url: pairing.url, serverId: pairing.serverId, token: result.token)
        } catch {
            failed(socket, error)
            throw error
        }
    }

    public func open(_ credential: Credential) async throws {
        let socket = connect(credential.url)
        do {
            let _: OpenResult = try await request("session.open", [
                "serverId": credential.serverId, "token": credential.token,
            ])
            token = credential.token
        } catch {
            failed(socket, error)
            throw error
        }
    }

    private func rpc<T: Decodable>(_ method: String, _ params: [String: Any] = [:]) async throws -> T {
        guard let token else { throw DeckError.disconnected }
        var params = params
        params["token"] = token
        return try await request(method, params)
    }

    public func bots() async throws -> [Bot] {
        let result: BotsResult = try await rpc("bots.list")
        return result.items
    }

    public func chats(botId: String? = nil, cursor: Int64? = nil) async throws -> ChatPage {
        var params: [String: Any] = [:]
        params["botId"] = botId
        params["cursor"] = cursor
        return try await rpc("chats.list", params)
    }

    public func create(botId: String) async throws -> Chat {
        let result: ChatResult = try await rpc("chats.create", ["botId": botId])
        return result.chat
    }

    public func messages(chatId: String, after cursor: Int64? = nil) async throws -> MessagePage {
        var params: [String: Any] = ["chatId": chatId]
        params["cursor"] = cursor
        return try await rpc("messages.list", params)
    }

    public func send(chatId: String, clientMessageId: String, text: String) async throws -> Message {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 8192
        else { throw DeckError.invalidText }
        let result: SendResult = try await rpc("messages.send", [
            "chatId": chatId, "clientMessageId": clientMessageId, "text": text,
        ])
        return result.message
    }

    public func cancel(chatId: String, turnId: Int64) async throws -> Bool {
        let result: CancelResult = try await rpc("turn.cancel", ["chatId": chatId, "turnId": turnId])
        return result.cancelled
    }

    public func respond(chatId: String, approvalId: Int64, optionId: String?) async throws -> Bool {
        let result: ApprovalResult = try await rpc("approval.respond", [
            "chatId": chatId, "approvalId": approvalId, "optionId": optionId as Any? ?? NSNull(),
        ])
        return result.accepted
    }
}
