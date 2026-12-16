import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatEngine, MAX_FILE_BYTES, checkImages, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);

test("legacy chat.send images: valid PNG/JPEG base64 (and data: URLs) pass, normalised to plain base64", () => {
  assert.deepEqual(checkImages(undefined), []);
  assert.deepEqual(checkImages([PNG.toString("base64"), JPEG.toString("base64")]), [PNG.toString("base64"), JPEG.toString("base64")]);
  assert.deepEqual(checkImages([`data:image/jpeg;base64,${JPEG.toString("base64")}`]), [JPEG.toString("base64")]);
});

test("legacy chat.send images: count, size, base64 and format are checked with clear errors", () => {
  assert.throws(() => checkImages("abc"), /images must be a list/);
  assert.throws(() => checkImages(Array(6).fill(PNG.toString("base64"))), /up to 5 images/);
  assert.throws(() => checkImages([42]), /must be base64 text/);
  assert.throws(() => checkImages([""]), /The image is empty/);
  assert.throws(() => checkImages(["not base64!!"]), /isn't valid base64/);
  assert.throws(() => checkImages([PNG.toString("base64"), Buffer.from("GIF89a....").toString("base64")]), /Image 2 isn't a PNG or JPEG/);
  const huge = Buffer.alloc(MAX_FILE_BYTES + 1);
  PNG.copy(huge);
  assert.throws(() => checkImages([huge.toString("base64")]), /larger than 20 MB/);
});

test("chat.send refuses bad images before saving anything", () => {
  const stub = <T,>(o: object): T => new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
  const db = new Db(":memory:");
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({}),
    settings: stub({ get: () => ({ provider: "local", autonomy: "confirm-risky", voice: { speakReplies: false } }) as never }),
    providers: { local: stub({ id: "local", runTurn: () => new Promise<never>(() => {}) }) } as never,
    defaultModel: () => "jarvis",
    voice: () => null,
  });
  const chat = new ChatEngine(d);
  assert.throws(() => chat.send({ text: "look", images: ["%%%"] }, null), /isn't valid base64/);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages")!.n, 0);
  const ok = chat.send({ text: "", images: [PNG.toString("base64")] }, null);
  assert.ok(ok.userMessageId);
  chat.cancelAll();
  db.close();
});
