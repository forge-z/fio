import Foundation

public struct Timeline {
    private var messages: [Int64: Message] = [:]
    private var statuses: [Int64: TurnStatus] = [:]
    private var lastApprovalEvent = 0
    public private(set) var approval: Approval?
    public private(set) var cursor: Int64?
    public var approvalVersion: Int { lastApprovalEvent }
    public var items: [Message] { messages.values.sorted { $0.seq < $1.seq } }
    public var turn: Message? { messages.values.filter { $0.role == .user }.max { $0.seq < $1.seq } }
    public var preview: String? {
        if let turn, let reply = messages.values.first(where: { $0.turnId == turn.seq }) { return reply.text }
        return turn?.text
    }

    public init() {}

    public mutating func add(_ message: Message) {
        if let status = message.status { setStatus(status, for: message.seq) }
        var updated = message
        updated.status = statuses[message.seq]
        messages[message.seq] = updated
    }

    public mutating func setStatus(_ status: TurnStatus, for id: Int64) {
        if let previous = statuses[id],
           !previous.active || (previous == .running && status == .queued) { return }
        statuses[id] = status
        messages[id]?.status = status
    }

    public mutating func reconcile(_ page: MessagePage, approvalVersion: Int) {
        for message in page.items { add(message) }
        if let turn = page.turn { add(turn) }
        if let seq = page.items.last?.seq { cursor = max(cursor ?? 0, seq) }
        if approvalVersion == lastApprovalEvent { approval = page.approval }
    }

    public mutating func request(_ approval: Approval) {
        lastApprovalEvent += 1
        self.approval = approval
    }

    public mutating func resolve(_ approvalId: Int64) {
        lastApprovalEvent += 1
        if approval?.id == approvalId { approval = nil }
    }
}
