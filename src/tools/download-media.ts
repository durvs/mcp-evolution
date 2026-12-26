import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import type { ToolRegistry } from "../registry.js";
import { McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { InstanceClient } from "../evolution-client.js";
import type { RecipientPolicy } from "../guards/recipients.js";
import { GuardError } from "../errors.js";
import { extractMessages, mimeToExt } from "../util/normalize.js";

const MEDIA_DIR = "/tmp/mcp-evolution-media";

/** Inline content goes into the caller's context, so keep it bounded. */
const MAX_INLINE_BYTES = 8 * 1024 * 1024;

const schema = {
  message: z.object({
    key: z.object({
      remoteJid: z.string().min(1).describe("Chat JID"),
      fromMe: z.boolean().describe("Whether sent by this instance"),
      id: z.string().min(1).describe("Message ID"),
    }),
  }).describe("Message object containing the media"),
  convertToMp4: z.boolean().optional().describe("Convert audio to mp4 format (forwarded to Evolution)"),
  inline: z
    .boolean()
    .optional()
    .describe(
      "Return the media itself as MCP content instead of writing it to disk (max 8 MB). " +
        "Needed over HTTP, where the server's disk is not reachable by the caller."
    ),
};

interface EvolutionMediaResponse {
  base64?: string;
  mediaType?: string;
  mimetype?: string;
  [key: string]: unknown;
}

/**
 * Evolution resolves media by message id alone and ignores the remoteJid it receives, so the
 * generic recipient guard (which only sees the caller's remoteJid) cannot protect this tool.
 * Check the chat each stored message with that id really belongs to.
 */
async function assertMessageAllowed(client: InstanceClient, recipients: RecipientPolicy, id: string): Promise<void> {
  const data = await client.post(`/chat/findMessages/${client.instanceName}`, { where: { key: { id } } });
  const matches = (extractMessages(data) as { key?: { id?: string; remoteJid?: string } }[]).filter(
    (m) => m.key?.id === id
  );
  if (matches.length === 0 || !matches.every((m) => recipients.isAllowed(m.key?.remoteJid))) {
    throw new GuardError("Message not found in an allowed chat (EVOLUTION_ALLOWED_RECIPIENTS).");
  }
}

function inlineResult(base64: string, mimetype: string, size: number, messageId: string): CallToolResult {
  if (size > MAX_INLINE_BYTES) {
    return {
      isError: true,
      content: [{ type: "text", text: `Media has ${size} bytes; inline is limited to ${MAX_INLINE_BYTES}.` }],
    };
  }
  const info = { type: "text" as const, text: JSON.stringify({ mimetype, size, messageId }, null, 2) };
  if (mimetype.startsWith("image/")) return { content: [info, { type: "image", data: base64, mimeType: mimetype }] };
  if (mimetype.startsWith("audio/")) return { content: [info, { type: "audio", data: base64, mimeType: mimetype }] };
  const uri = `whatsapp-media://${encodeURIComponent(messageId)}`;
  return { content: [info, { type: "resource", resource: { uri, mimeType: mimetype, blob: base64 } }] };
}

export function registerDownloadMedia(server: ToolRegistry): void {
  server.registerTool(
    "download_media",
    {
      title: "Download Media",
      description:
        "Download media from a WhatsApp message and write it to disk. " +
        "Returns { path, mimetype, size, messageId } — NOT raw base64 (prevents context overflow). " +
        "File is written to /tmp/mcp-evolution-media/<instance>-<messageId>.<ext>. " +
        "Caller is responsible for cleanup (rm the file when done). " +
        "Pass inline=true to receive the content instead of a server-side path.",
      inputSchema: schema,
    },
    async (args, { client, recipients }) => {
      try {
        if (recipients.restricted) await assertMessageAllowed(client, recipients, args.message.key.id);

        const payload: Record<string, unknown> = { message: args.message };
        if (args.convertToMp4 !== undefined) payload["convertToMp4"] = args.convertToMp4;

        const data = await client.post(
          `/chat/getBase64FromMediaMessage/${client.instanceName}`,
          payload
        ) as EvolutionMediaResponse;

        const base64 = data.base64;
        if (!base64) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: "Evolution returned no base64 data for this message." }],
          };
        }

        const mimetype = data.mimetype ?? data.mediaType ?? "application/octet-stream";
        const messageId = args.message.key.id;
        const buf = Buffer.from(base64, "base64");

        if (args.inline) return inlineResult(base64, mimetype, buf.length, messageId);

        const ext = mimeToExt(mimetype);
        const filename = `${client.instanceName}-${messageId}.${ext}`;
        const filePath = path.join(MEDIA_DIR, filename);

        // Ensure media dir exists (mode 0700 — only root/owner readable)
        await fs.mkdir(MEDIA_DIR, { recursive: true, mode: 0o700 });

        await fs.writeFile(filePath, buf, { mode: 0o600 });

        const result = { path: filePath, mimetype, size: buf.length, messageId };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (e) {
        if (e instanceof McpError) return { isError: true, content: [{ type: "text" as const, text: e.message }] };
        throw e;
      }
    }
  );
}
