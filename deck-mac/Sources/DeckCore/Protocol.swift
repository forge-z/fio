import Foundation

public struct Credential: Codable, Sendable {
    public let url: URL
    public let serverId: String
    public let token: String

    public init(url: URL, serverId: String, token: String) {
        self.url = url
        self.serverId = serverId
        self.token = token
    }
}

public struct Pairing: Sendable {
    public let url: URL
    public let serverId: String
    public let code: String
    public let label: String

    public init(url: String, code: String, label: String) throws {
        guard var parts = URLComponents(string: url.trimmingCharacters(in: .whitespacesAndNewlines)),
              parts.scheme?.lowercased() == "wss", let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              ["", "/", "/v1/deck"].contains(parts.percentEncodedPath)
        else { throw DeckError.invalidURL }
        parts.scheme = "wss"
        parts.path = "/v1/deck"
        guard let endpoint = parts.url else { throw DeckError.invalidURL }
        let pieces = code.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ".", omittingEmptySubsequences: false)
        guard pieces.count == 2, Self.valid(pieces[0], count: 1...48), Self.valid(pieces[1], count: 16...16)
        else { throw DeckError.invalidCode }
        let name = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.utf16.count <= 64,
              !name.unicodeScalars.contains(where: {
                  switch $0.properties.generalCategory {
                  case .control, .format, .surrogate, .privateUse, .unassigned: true
                  default: false
                  }
              })
        else { throw DeckError.invalidLabel }
        self.url = endpoint
        serverId = String(pieces[0])
        self.code = String(pieces[1])
        self.label = name
    }

    private static func valid(_ value: Substring, count: ClosedRange<Int>) -> Bool {
        count.contains(value.utf8.count) && value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }
}

public enum DeckError: LocalizedError, Equatable {
    case invalidURL, invalidCode, invalidLabel, invalidText, frameTooLarge
    case disconnected, timedOut, invalidResponse, keychain(Int32)

    public var errorDescription: String? {
        switch self {
        case .invalidURL: "Informe uma URL wss:// do relay, sem credenciais, com caminho opcional /v1/deck."
        case .invalidCode: "Informe o código completo no formato servidor.código."
        case .invalidLabel: "Escolha um nome de dispositivo de 1 a 64 caracteres."
        case .invalidText: "Escreva uma mensagem de até 8.192 unidades UTF-16."
        case .frameTooLarge: "A mensagem excede o limite de 32 KiB do relay."
        case .disconnected: "Sem conexão com o servidor."
        case .timedOut: "O relay não respondeu a tempo."
        case .invalidResponse: "O relay enviou uma resposta inválida."
        case .keychain(let status): "Não foi possível acessar as Chaves do macOS (\(status))."
        }
    }
}

public struct RPCError: Decodable, LocalizedError {
    public let code: Int
    public let message: String
    public var errorDescription: String? { message }
}

public struct Bot: Decodable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let label: String
    public let status: String
    public let harness: String?
}

public struct Chat: Decodable, Identifiable, Sendable {
    public let id: String
    public let botId: String
    public let createdAt: Int64
    public let updatedAt: Int64
    public let activity: Int64

    public var updated: Date { Date(timeIntervalSince1970: Double(updatedAt) / 1000) }
}

public enum TurnStatus: String, Decodable, Sendable {
    case queued, running, completed, failed, cancelled, interrupted
    public var active: Bool { self == .queued || self == .running }
}

public struct Message: Decodable, Identifiable, Sendable {
    public enum Role: String, Decodable, Sendable { case user, assistant }
    public let seq: Int64
    public let chatId: String
    public let role: Role
    public let text: String
    public let createdAt: Int64
    public let clientMessageId: String?
    public let turnId: Int64?
    public var status: TurnStatus?

    public var id: Int64 { seq }
}

public struct Approval: Decodable, Identifiable, Sendable {
    public struct Option: Decodable, Identifiable, Sendable {
        public let optionId: String
        public let name: String
        public let kind: String
        public var id: String { optionId }
    }

    public let chatId: String
    public let turnId: Int64
    public let approvalId: Int64
    public let title: String
    public let options: [Option]
    public let expiresAt: Int64
    public var id: Int64 { approvalId }
    public var expiry: Date { Date(timeIntervalSince1970: Double(expiresAt) / 1000) }
}

public struct MessagePage: Decodable, Sendable {
    public let items: [Message]
    public let nextCursor: Int64?
    public let turn: Message?
    public let approval: Approval?
}

public struct ChatPage: Decodable, Sendable {
    public let items: [Chat]
    public let nextCursor: Int64?
}

struct MessageAdded: Decodable { let message: Message }
struct TurnChanged: Decodable { let chatId: String; let turnId: Int64; let status: TurnStatus }
struct ApprovalResolved: Decodable { let chatId: String; let approvalId: Int64 }

public enum DeckEvent: Sendable {
    case message(Message)
    case turn(chatId: String, turnId: Int64, status: TurnStatus)
    case approval(Approval)
    case resolved(chatId: String, approvalId: Int64)

    static func decode(method: String, data: Data) throws -> DeckEvent? {
        let decoder = JSONDecoder()
        switch method {
        case "message.added": return .message(try decoder.decode(MessageAdded.self, from: data).message)
        case "turn.status":
            let event = try decoder.decode(TurnChanged.self, from: data)
            return .turn(chatId: event.chatId, turnId: event.turnId, status: event.status)
        case "approval.requested": return .approval(try decoder.decode(Approval.self, from: data))
        case "approval.resolved":
            let event = try decoder.decode(ApprovalResolved.self, from: data)
            return .resolved(chatId: event.chatId, approvalId: event.approvalId)
        default: return nil
        }
    }
}
