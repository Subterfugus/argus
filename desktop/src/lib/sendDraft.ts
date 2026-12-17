import { collectUploads } from "./attachments";
import { getDraft, NEW_CHAT_DRAFT, rpc, setDraft, toast, useJarvis } from "./store";
import { newTurnId } from "./turnId";

/** Chat and Home both keep their draft when their composer goes away. Claim it synchronously, before
 * reading files, so even two submit events in one render can only dispatch one request. */
export async function sendDraft(draftKey: string, conversationId?: string) {
  const draft = getDraft(draftKey);
  const text = draft.text.trim();
  const { conn, newChatModel } = useJarvis.getState();
  if (conn !== "connected" || draft.delivery?.pending || (!text && !draft.files.length)) return;

  const model = draftKey === NEW_CHAT_DRAFT ? newChatModel : null;
  const requestKey = (target?: string) => JSON.stringify([target, text, model?.provider, model?.model, draft.files.map((f) => f.key)]);
  // Home's short-lived conversation selection can disappear on remount or expire while offline.
  const previous = draft.delivery;
  if (!conversationId && previous && previous.key === requestKey(previous.conversationId)) conversationId = previous.conversationId;
  const key = requestKey(conversationId);
  const id = draft.delivery?.key === key ? draft.delivery.id : newTurnId();
  const delivery = { key, id, pending: true, conversationId };
  setDraft(draftKey, (d) => ({ ...d, delivery }));
  // A change of main PC retires the whole draft, including any pending uploads and acknowledgements.
  const current = () => getDraft(draftKey).delivery === delivery;
  try {
    const files = draft.files.length ? await collectUploads(draft.files) : undefined;
    if (!current()) return;
    const res = await rpc(
      "chat.send",
      {
        conversationId,
        text,
        source: "desktop-text",
        clientTurnId: id,
        ...(files ? { files } : {}),
        ...(model ? { provider: model.provider, model: model.model } : {}),
      },
      files ? 120_000 : undefined,
    );
    if (!current()) return;
    // Text edited and attachments added after submit belong to the next send.
    const rest = getDraft(draftKey);
    for (const f of draft.files) if (f.preview && rest.files.includes(f)) URL.revokeObjectURL(f.preview);
    const remaining = {
      text: rest.rev === draft.rev ? "" : rest.text,
      rev: rest.rev,
      files: rest.files.filter((f) => !draft.files.includes(f)),
    };
    if (draftKey === NEW_CHAT_DRAFT) {
      // The first message pinned the selected model. Anything typed meanwhile follows the new chat.
      // The new chat might already be open via a live update. Don't overwrite a separate draft there.
      const canMove = !useJarvis.getState().drafts[res.conversationId];
      if (canMove && (remaining.text || remaining.files.length)) setDraft(res.conversationId, () => remaining);
      if (useJarvis.getState().newChatModel === model) useJarvis.setState({ newChatModel: null });
      setDraft(draftKey, () => canMove ? { text: "", rev: 0, files: [] } : remaining);
    } else setDraft(draftKey, () => remaining);
    return res;
  } catch (e) {
    if (!current()) return;
    setDraft(draftKey, (d) => ({ ...d, delivery: { ...delivery, pending: false } }));
    toast({ title: "Couldn't confirm delivery", body: e instanceof Error ? e.message : String(e), level: "error" });
  }
}
