import { z } from "zod";
import type { ToolRegistry } from "../registry.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { JidSchema } from "../schemas.js";
import { fetchMessageWindow } from "../util/fetch-messages.js";

const schema = {
  remoteJid: JidSchema,
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .optional()
    .describe("Max messages to return (default 50, max 200)."),
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .optional()
    .describe("Skip the N newest messages (default 0). Page back with offset += limit until fewer than limit come back."),
};

export function registerFindMessages(server: ToolRegistry): void {
  server.registerTool(
    "find_messages",
    {
      title: "Find Messages",
      description:
        "Find messages by remoteJid (phone number or group JID) for the selected instance. " +
        "Returns normalized { id, fromMe, remoteJid, pushName?, participant?, timestamp, type, text, fileName?, mediaKey?, quotedMessageId? }, newest first — raw payload dropped to prevent overflow.",
      inputSchema: schema,
    },
    async (args, { client }) => {
      try {
        const limit = args.limit ?? 50;
        const offset = args.offset ?? 0;

        const normalized = await fetchMessageWindow(client, args.remoteJid, limit, offset);

        return {
          content: [{ type: "text" as const, text: JSON.stringify(normalized, null, 2) }],
        };
      } catch (e) {
        if (e instanceof McpError) {
          return { isError: true, content: [{ type: "text" as const, text: e.message }] };
        }
        throw e;
      }
    }
  );
}
