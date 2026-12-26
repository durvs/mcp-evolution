import { describe, it, expect, vi } from "vitest";
import type { InstanceClient } from "../src/evolution-client.js";
import type { ToolContext, ToolRegistry } from "../src/registry.js";
import { fetchMessageWindow } from "../src/util/fetch-messages.js";
import { normalizeMessage } from "../src/util/normalize.js";
import { registerDownloadMedia } from "../src/tools/download-media.js";
import { parseRecipientList, RecipientPolicy } from "../src/guards/recipients.js";
import { registerFindContacts } from "../src/tools/find-contacts.js";

const JID = "120363000000000000@g.us";

/** Newest first, ids m0..m(n-1), like Evolution's orderBy messageTimestamp desc. */
const history = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    key: { id: `m${i}`, fromMe: false, remoteJid: JID },
    messageTimestamp: 10_000 - i,
    message: { conversation: `t${i}` },
  }));

/** Same skip/take rules as Evolution 2.3.7 channel.service fetchMessages. */
function evolution(total: number) {
  const all = history(total);
  const post = vi.fn(async (_path: string, body: { page?: number; offset?: number }) => {
    const size = body.offset || 50;
    const page = body.page || 1;
    const records = all.slice(size * (page - 1), size * page);
    return { messages: { total, pages: Math.ceil(total / size), currentPage: page, records } };
  });
  return { post, client: { instanceName: "i", post } as unknown as InstanceClient };
}

const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `m${from + i}`);

describe("fetchMessageWindow", () => {
  it.each([
    [200, 0, 0, 200],
    [50, 50, 50, 100],
    [200, 200, 200, 320],
    [10, 5, 5, 15],
    [200, 50, 50, 250],
    [200, 310, 310, 320],
    [50, 400, 0, 0],
  ])("limit %i offset %i", async (limit, offset, from, to) => {
    const { client } = evolution(320);
    const out = await fetchMessageWindow(client, JID, limit, offset);
    expect(out.map((m) => m.id)).toEqual(ids(from, to));
  });

  it("walks a whole chat without gaps or repeats", async () => {
    const { client } = evolution(437);
    const seen: string[] = [];
    for (;;) {
      const batch = await fetchMessageWindow(client, JID, 200, seen.length);
      seen.push(...batch.map((m) => m.id));
      if (batch.length < 200) break;
    }
    expect(seen).toEqual(ids(0, 437));
  });

  it("slices locally when Evolution returns a bare array", async () => {
    const post = vi.fn(async () => history(30));
    const out = await fetchMessageWindow({ instanceName: "i", post } as unknown as InstanceClient, JID, 10, 15);
    expect(out.map((m) => m.id)).toEqual(ids(15, 25));
    expect(post).toHaveBeenCalledOnce();
  });
});

describe("normalizeMessage metadata", () => {
  it("skips envelope keys and keeps sender and file name", () => {
    const out = normalizeMessage({
      key: { id: "d1", remoteJid: JID, participant: "1@lid" },
      pushName: "Ana",
      message: { messageContextInfo: {}, documentMessage: { fileName: "extrato.csv" } },
    });
    expect(out).toMatchObject({
      type: "documentMessage",
      pushName: "Ana",
      participant: "1@lid",
      fileName: "extrato.csv",
      mediaKey: "d1",
    });
  });
});

type Handler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<{ isError?: boolean; content: unknown[] }>;
function handlerOf(register: (r: ToolRegistry) => void): Handler {
  let handler: Handler | undefined;
  register({ registerTool: (_n: string, _d: unknown, h: unknown) => void (handler = h as Handler) } as ToolRegistry);
  return handler!;
}

describe("download_media inline", () => {
  const run = (mimetype: string, base64: string) =>
    handlerOf(registerDownloadMedia)(
      { message: { key: { remoteJid: JID, fromMe: false, id: "a1" } }, inline: true },
      {
        client: { instanceName: "i", post: async () => ({ base64, mimetype }) },
        recipients: new RecipientPolicy(),
      } as unknown as ToolContext
    );

  it.each([
    ["audio/ogg; codecs=opus", "audio"],
    ["image/jpeg", "image"],
    ["text/csv", "resource"],
  ])("%s → %s content", async (mimetype, type) => {
    const data = Buffer.from("x").toString("base64");
    const out = await run(mimetype, data);
    expect(out.content[1]).toMatchObject({ type });
    expect(JSON.stringify(out.content[1])).toContain(data);
  });

  it("refuses media above the inline limit", async () => {
    const out = await run("image/jpeg", Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64"));
    expect(out.isError).toBe(true);
  });
});

describe("download_media recipient allowlist", () => {
  const OTHER = "120363999999999999@g.us";
  const run = async (stored: unknown[], inline: boolean) => {
    const post = vi.fn(async (path: string) =>
      path.includes("findMessages")
        ? { messages: { total: stored.length, records: stored } }
        : { base64: "eA==", mimetype: "image/jpeg" }
    );
    const call = handlerOf(registerDownloadMedia)(
      // The caller always claims the allowed chat.
      { message: { key: { remoteJid: JID, fromMe: false, id: "a1" } }, inline },
      {
        client: { instanceName: "i", post },
        recipients: new RecipientPolicy(parseRecipientList(JID, "TEST")),
      } as unknown as ToolContext
    );
    return { call, post };
  };
  const row = (remoteJid: string) => ({ key: { id: "a1", remoteJid } });

  it.each([
    ["other chat, inline", [row(OTHER)], true],
    ["other chat, disk", [row(OTHER)], false],
    ["same id in both chats", [row(JID), row(OTHER)], true],
    ["unknown id", [], true],
  ])("refuses: %s", async (_name, stored, inline) => {
    const { call, post } = await run(stored, inline);
    await expect(call).rejects.toThrow(/not found in an allowed chat/);
    expect(post.mock.calls.some(([p]) => p.includes("getBase64"))).toBe(false);
  });

  it("allows media stored in an allowed chat", async () => {
    const { call } = await run([row(JID)], true);
    expect((await call).content[1]).toMatchObject({ type: "image" });
  });
});

describe("find_contacts offset", () => {
  it("does not send offset to Evolution and pages locally", async () => {
    const contacts = Array.from({ length: 5 }, (_, i) => ({ remoteJid: `${i}@s.whatsapp.net` }));
    const post = vi.fn(async () => contacts);
    const out = await handlerOf(registerFindContacts)({ limit: 2, offset: 2 }, {
      client: { instanceName: "i", post },
      recipients: { restricted: false },
    } as unknown as ToolContext);
    expect(post.mock.calls[0]).toEqual(["/chat/findContacts/i", {}]);
    expect(JSON.parse((out.content[0] as { text: string }).text).map((c: { remoteJid: string }) => c.remoteJid[0])).toEqual(["2", "3"]);
  });
});
