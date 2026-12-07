import type { GitHubChannelEvents } from "eve/channels/github";

/**
 * The GitHub channel's `turn.started` handler. It replaces eve's built-in one (the eyes reaction, then a repository
 * checkout in the sandbox): the root agent sets `defaultTools: false` and never uses the sandbox, so the checkout
 * would only open a sandbox holding the App's git credentials. This keeps the reaction and never asks for the
 * sandbox. It lives here, apart from the channel, so a test can call it with a ctx whose getSandbox throws.
 */
export const reactOnTurnStarted: NonNullable<GitHubChannelEvents["turn.started"]> = async (_event, ctx) => {
  try {
    await ctx.channel.thread.react("eyes");
  } catch {
    // Match eve's default handler: a failed reaction does not block the turn.
  }
};
