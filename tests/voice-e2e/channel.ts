import { expect } from "@playwright/test";
import { RoomServiceClient } from "livekit-server-sdk";
import { VOICE_CHANNEL_ID } from "../../apps/api/src/services/account-voice.js";

// Loopback only. This is the account channel, never a screening-room id.
export const channelName = `voice:${VOICE_CHANNEL_ID}`;
export const rtc = new RoomServiceClient(
  "http://127.0.0.1:17880",
  "local-voice-gate-key",
  "local-voice-gate-secret-not-production-32-bytes",
);

export async function participants() {
  try {
    return await rtc.listParticipants(channelName);
  } catch (error) {
    // LiveKit may remove an empty channel just before teardown reads it.
    if (
      error instanceof Error &&
      /room.+(?:does not exist|not found)|not found/i.test(error.message)
    )
      return [];
    throw error;
  }
}

export async function connections() {
  return (await participants())
    .map(({ name, identity, sid }) => ({ name, identity, sid }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function expectChannelSize(size: number) {
  await expect.poll(async () => (await participants()).length).toBe(size);
}
