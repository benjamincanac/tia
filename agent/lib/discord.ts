import { connectDiscordCredentials } from "@vercel/connect/eve";

import { discordConnector } from "../config";

export const discordCredentials = connectDiscordCredentials(discordConnector());

/** Posts embeds without starting an agent turn. */
export async function postEmbeds(channelId: string, embeds: Record<string, unknown>[]): Promise<void> {
  const token = discordCredentials.botToken;
  const botToken = typeof token === "function" ? await token() : token;
  const response = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: { authorization: `Bot ${botToken}`, "content-type": "application/json" },
    body: JSON.stringify({ embeds, allowed_mentions: { parse: [] } }),
  });
  if (!response.ok) throw new Error(`Discord ${response.status}: ${(await response.text()).slice(0, 300)}`);
}
