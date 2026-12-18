import { INPUT_LIMIT } from "./protocol.js";
import { DeckState, type DeckMessage, type TurnStatus } from "./state.js";

type Option = { optionId: string; name: string; kind: string };
export type DeckApproval = {
  chatId: string;
  turnId: number;
  approvalId: number;
  title: string;
  options: Option[];
  expiresAt: number;
};
export type DeckEvent = (method: string, params: object) => void;
export type DeckBot = {
  receiveDeck(message: DeckMessage, deviceId: string): boolean;
  cancelDeck(chatId: string): Promise<boolean>;
  respondDeck(
    chatId: string,
    approvalId: number,
    optionId: string | null,
  ): boolean;
};

export class DeckChannel {
  readonly approvals = new Map<string, DeckApproval>();

  constructor(
    private readonly state: DeckState,
    private readonly emit: DeckEvent,
  ) {}

  accepted(message: DeckMessage) {
    this.emit("message.added", { message });
    this.emit("turn.status", {
      chatId: message.chatId,
      turnId: message.seq,
      status: "queued",
    });
  }

  turn(chatId: string, turnId: number, status: TurnStatus, text?: string) {
    const final =
      text &&
      (text.length > INPUT_LIMIT ? text.slice(0, INPUT_LIMIT - 1) + "…" : text);
    const result = this.state.transition(chatId, turnId, status, final);
    if (!result) return;
    if (result.message) this.emit("message.added", { message: result.message });
    this.emit("turn.status", { chatId, turnId, status });
  }

  request(approval: DeckApproval) {
    this.approvals.set(approval.chatId, approval);
    this.emit("approval.requested", approval);
  }

  resolved(chatId: string, approvalId: number) {
    if (this.approvals.get(chatId)?.approvalId !== approvalId) return;
    this.approvals.delete(chatId);
    this.emit("approval.resolved", { chatId, approvalId });
  }
}
