import { sdk } from "@omnara/sdk";
import { findAgentProfile, omnaraApi } from "./omnara-api";

const SWEEP_INTERVAL_MS = 15 * 60_000;
const EXPIRY_MS = 60 * 60_000;
const MAX_ARCHIVES_PER_SWEEP = 100;
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * Archives finished fixture agents.
 *
 * Every probe thread launches a hosted agent that stays active until it is
 * archived, and Omnara limits the active agents of an organization. Once the
 * limit is reached, live chats fail too.
 *
 * Fixture runs call the returned function. It does work at most once per
 * interval, and only on idle agents of the fixture profile that have been
 * quiet for an hour. Agents of the live profile are never touched.
 */
export function createFixtureAgentRetention(
  env: Readonly<Record<string, string | undefined>>,
  fixtureProfile: string,
) {
  let nextSweepAt = 0;

  return async function archiveExpiredFixtureAgents(): Promise<void> {
    const now = Date.now();
    if (now < nextSweepAt) return;
    nextSweepAt = now + SWEEP_INTERVAL_MS;

    let archived = 0;
    try {
      const api = omnaraApi(env);
      const profile = await findAgentProfile(api, fixtureProfile);
      if (!profile) throw new Error("fixture profile not found");

      // Read the whole list before archiving, so the cursor stays valid.
      const expired: string[] = [];
      let cursor: string | undefined;
      do {
        const { data: page } = await sdk.listAgents({
          client: api.client,
          path: api.path,
          query: { agent_profile_id: profile.id, limit: 100, cursor },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        for (const agent of page?.data ?? []) {
          if (
            agent.agent_profile_id === profile.id &&
            agent.activity?.state === "idle" &&
            Date.parse(agent.activity.last_activity_at) < now - EXPIRY_MS
          )
            expired.push(agent.id);
        }
        cursor = page?.next_cursor ?? undefined;
      } while (cursor);

      // Newest first in the API, so the oldest agents are at the end.
      for (const agentID of expired.slice(-MAX_ARCHIVES_PER_SWEEP)) {
        await sdk.archiveAgent({
          client: api.client,
          path: { ...api.path, agentID },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        archived++;
      }
    } catch {
      // The next interval retries. SDK errors can contain credentials.
      console.error(
        `[omnara] Fixture agent cleanup stopped after ${archived} archived.`,
      );
    }
  };
}
