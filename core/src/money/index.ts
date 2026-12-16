/**
 * The local money ledger (see service.ts). Integration hooks:
 * - ingestTransactionText({ source, text, receivedAt, sender? }): outside text that may be a transaction
 *   (bank alert or receipt emails from the mail module's onNewMail, SMS).
 * - briefingSection() (briefing.ts): bills due soon and unusual charges for the morning briefing.
 */
export { ingestTransactionText, MoneyService, setActiveMoney, activeMoney, type IngestInput, type IngestResult } from "./service.ts";
export { briefingSection } from "./briefing.ts";
export { moneyTools } from "./tools.ts";
export { importRequest } from "./rpc.ts";
export { phoneMoneyText } from "./phone.ts";
