import { defaultDiscordAuth, discordChannel } from "eve/channels/discord";
import { call, type InteractionOption } from "eve/events";
import { z } from "zod";

import { isMaintainer, requireApproval } from "../config";
import { buildComment, reporterText } from "../lib/apply";
import { loadTriageContext } from "../lib/context";
import { discordCredentials } from "../lib/discord";
import { emptyPlan } from "../lib/plan";
import { getPlan, markPromptAnswered, swapApprovalPrompt } from "../lib/store";

const applyInput = z.object({ owner: z.string(), repo: z.string(), issueNumber: z.number(), comment: z.string() });

/**
 * What an approval would write, in the prompt itself. "Approve tool call: apply_triage" alone asks
 * a maintainer to say yes to something they cannot see.
 */
async function describeWrite(input: unknown, runId: string): Promise<string> {
  const parsed = applyInput.safeParse(input);
  if (!parsed.success) return "";
  const { owner, repo, issueNumber, comment } = parsed.data;
  const ref = { owner, repo, issueNumber };
  const context = await loadTriageContext(ref).catch(() => null);
  const recorded = await getPlan(ref);
  const plan = recorded ?? emptyPlan(ref, runId, true);

  const title = context ? ` ${context.issue.title.replaceAll(/[*_`~|<>[\]]/g, "")}` : "";
  const lines = [`**[${owner}/${repo}#${issueNumber}](<https://github.com/${owner}/${repo}/issues/${issueNumber}>)**${title}`];
  if (plan.setType) lines.push(`Type: ${context?.issue.type ? `${context.issue.type} → ` : ""}${plan.setType}`);
  // The plan is what the steps asked for. Only labels the issue carries can be removed, and only ones it lacks added.
  const current = context?.issue.labels ?? [];
  const add = plan.addLabels.filter((label) => !current.includes(label));
  const remove = plan.removeLabels.filter((label) => !context || current.includes(label));
  if (add.length) lines.push(`Add: ${add.join(", ")}`);
  if (remove.length) lines.push(`Remove: ${remove.join(", ")}`);
  if (plan.quiet && !plan.security) lines.push(`No comment: ${plan.quiet}`);

  // What `apply_triage` would post, built the same way.
  const body = context ? buildComment(context.config, plan, reporterText(recorded, comment), context.reproduction) : reporterText(recorded, comment);
  if (body) lines.push("", body.length > 900 ? `${body.slice(0, 900)}…` : body);
  return lines.join("\n");
}

const appliedOutput = z.object({
  dryRun: z.boolean(),
  blocked: z.string().nullable(),
  setType: z.string().nullable(),
  addedLabels: z.array(z.string()),
  removedLabels: z.array(z.string()),
  comment: z.string().nullable(),
});

/**
 * eve no longer exports its renderer, so the buttons are built here with the custom id its press
 * handler decodes. tia only asks approvals, which always carry options.
 */
function optionButtons(interactionId: string, options: readonly InteractionOption[] = []) {
  const style = (option: InteractionOption) => (option.style === "primary" ? 1 : option.style === "danger" ? 4 : 2);
  const rows = [];
  for (let i = 0; i < Math.min(options.length, 25); i += 5) {
    rows.push({
      type: 1,
      components: options.slice(i, i + 5).map((option) => ({
        type: 2,
        style: style(option),
        label: option.label.slice(0, 80),
        custom_id: `eve_input:${JSON.stringify([interactionId, option.id])}`,
      })),
    });
  }
  return rows;
}

/** A real write only happens behind an approval when approvals are on, so a written result was approved. */
function wasApproved(output: unknown): boolean {
  const applied = appliedOutput.safeParse(output);
  if (!applied.success || !requireApproval()) return false;
  const { dryRun, blocked, setType, addedLabels, removedLabels, comment } = applied.data;
  return !dryRun && blocked === null && Boolean(setType || addedLabels.length || removedLabels.length || comment);
}

/**
 * Two uses without a server: `/ask` in a DM with the app, and the DM channel that receives
 * approval prompts and the weekly digest.
 */
export default discordChannel({
  credentials: discordCredentials,
  onCommand(_ctx, interaction) {
    // The backlog conversation can trigger re-triage, so it is limited to maintainers.
    if (!isMaintainer(interaction.user.id)) return null;
    return { auth: defaultDiscordAuth(interaction) };
  },
  // eve drops every press while `onCommand` is custom and this is not set. Same gate as `/ask`.
  onAnswers(ctx, interaction) {
    if (!isMaintainer(interaction.user.id)) return null;
    return { auth: ctx.defaultAuth };
  },
  events: {
    // A scheduled run speaks through its approval prompt alone. The prompt says what would be written
    // and its button what was decided, so the model's own summary is noise, and a run that asked
    // nothing posts nothing: a sweep would otherwise notify once per issue.
    async "content.completed"(event, { channel }) {
      const { phase, kind, value } = event.data;
      if (phase !== "reply" || kind !== "text" || typeof value !== "string" || !value) return;
      if (!channel.discord.interactionToken) return;
      await channel.discord.post(value);
    },
    async "interaction.opened"(event, ctx) {
      const { channel } = ctx;
      const { interactionId, request, subject } = event.data;
      const action = "callId" in subject ? call(ctx.view, subject.callId) : undefined;
      const detail = action?.name === "apply_triage" ? await describeWrite(action.input, `${ctx.session.id}:${ctx.session.turn.id}`) : "";
      const posted = await channel.discord.post({
        allowed_mentions: { parse: [] },
        components: optionButtons(interactionId, request.options),
        content: (detail ? `${detail}\n\n${request.prompt}` : request.prompt).slice(0, 1_900),
      });
      // A run started from a schedule has posted nothing so far. eve routes a press on any message it
      // posted back to the session, and the prompt becomes the message the result edits.
      if (channel.discord.interactionToken || !posted.id) return;
      const { channelId } = channel.discord;
      channel.state.conversationId = posted.id;
      // A newer run on the same issue replaced the plan an older prompt would apply. Its buttons go,
      // so the same issue is never shown twice as waiting.
      const ref = applyInput.safeParse(action?.input);
      const previous = ref.success ? await swapApprovalPrompt(ref.data, { channelId, messageId: posted.id }) : null;
      if (previous) {
        const superseded = [{ type: 1, components: [{ type: 2, style: 2, label: "Superseded", custom_id: "tia:answered", disabled: true }] }];
        await channel.discord
          .request(`/channels/${previous.channelId}/messages/${previous.messageId}`, { components: superseded }, { botAuth: true, method: "PATCH" })
          .catch(() => undefined);
      }
    },
    // eve only edits the prompts it posted itself, so the buttons of an answered prompt would stay
    // clickable. They are replaced by the answer when the result shows there was a prompt, and
    // cleared otherwise. A run that asked nothing still has its placeholder id and no message to edit.
    async "call.settled"(event, ctx) {
      const { channelId, conversationId, interactionToken } = ctx.channel.discord;
      if (call(ctx.view, event.data.callId)?.name !== "apply_triage") return;
      if (interactionToken || !/^\d+$/.test(conversationId)) return;
      const { outcome, output } = event.data;
      const answer = outcome === "rejected" ? "Cancelled" : outcome === "completed" && wasApproved(output) ? "Approved" : null;
      const components = answer
        ? [{ type: 1, components: [{ type: 2, style: answer === "Approved" ? 3 : 2, label: answer, custom_id: "tia:answered", disabled: true }] }]
        : [];
      if (answer) await markPromptAnswered(conversationId).catch(() => undefined);
      await ctx.channel.discord
        .request(`/channels/${channelId}/messages/${conversationId}`, { components }, { botAuth: true, method: "PATCH" })
        .catch(() => undefined);
    },
  },
});
