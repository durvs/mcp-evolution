import type { InstanceClient } from "../evolution-client.js";
import { extractMessages, normalizeMessage, type NormalizedMessage } from "./normalize.js";

function isPaginated(data: unknown): data is { messages: { pages?: number } } {
  if (!data || typeof data !== "object" || !("messages" in data)) return false;
  const messages = (data as { messages: unknown }).messages;
  return Boolean(messages) && typeof messages === "object" && !Array.isArray(messages);
}

/**
 * Return messages [offset, offset + limit) of a chat, newest first.
 *
 * Evolution v2 names are misleading: `offset` is the PAGE SIZE (default 50) and `page` is the
 * 1-based page; `limit` is ignored. Sending our offset as-is capped every chat at 50 messages.
 */
export async function fetchMessageWindow(
  client: InstanceClient,
  remoteJid: string,
  limit: number,
  offset: number
): Promise<NormalizedMessage[]> {
  const skipInPage = offset % limit;
  const firstPage = Math.floor(offset / limit) + 1;
  // A window that is not aligned to the page size spans two pages.
  const lastPage = skipInPage === 0 ? firstPage : firstPage + 1;

  const rows: unknown[] = [];
  for (let page = firstPage; page <= lastPage; page++) {
    const data = await client.post(`/chat/findMessages/${client.instanceName}`, {
      where: { key: { remoteJid } },
      page,
      offset: limit,
      limit,
    });
    const records = extractMessages(data);

    // Bare arrays come from versions without paging: they hold the whole list already.
    if (!isPaginated(data)) return normalizeAll(records.slice(offset, offset + limit));

    rows.push(...records);
    if (records.length < limit) break;
  }

  return normalizeAll(rows.slice(skipInPage, skipInPage + limit));
}

function normalizeAll(rows: unknown[]): NormalizedMessage[] {
  return rows.map((m) => normalizeMessage(m as Parameters<typeof normalizeMessage>[0]));
}
