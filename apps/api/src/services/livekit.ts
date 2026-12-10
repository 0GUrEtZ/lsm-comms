import {
  AccessToken,
  EgressClient,
  EncodedFileOutput,
  EncodedFileType,
  RoomServiceClient,
  S3Upload,
  TrackSource,
  TrackType,
  WebhookReceiver,
} from "livekit-server-sdk";
import type { RecordingMode } from "@lsm/shared";
import { env } from "../env.js";

const roomService = new RoomServiceClient(
  env.LIVEKIT_HOST,
  env.LIVEKIT_API_KEY,
  env.LIVEKIT_API_SECRET,
);

const egressClient = new EgressClient(
  env.LIVEKIT_HOST,
  env.LIVEKIT_API_KEY,
  env.LIVEKIT_API_SECRET,
);

const webhookReceiver = new WebhookReceiver(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);

export async function createLivekitParticipantToken(input: {
  roomName: string;
  identity: string;
  name: string;
  isExternal: boolean;
  isAiAgent?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
}): Promise<string> {
  const token = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
    identity: input.identity,
    name: input.name,
    metadata: JSON.stringify({
      isExternal: input.isExternal,
      isAiAgent: Boolean(input.isAiAgent),
    }),
    ttl: "4h",
  });

  token.addGrant({
    room: input.roomName,
    roomJoin: true,
    canPublish: input.canPublish ?? true,
    canSubscribe: input.canSubscribe ?? true,
    canPublishData: input.canPublish ?? true,
  });

  return token.toJwt();
}

export async function startMeetingRecording(input: {
  roomName: string;
  s3Key: string;
  mode?: RecordingMode;
}): Promise<{ egressId: string }> {
  const mode: RecordingMode = input.mode ?? "audio_video";
  const isAudioOnly = mode === "audio_only";

  // Внутри Docker сети Egress обращается к SeaweedFS S3 по http://seaweedfs:8333
  const egressS3Endpoint = env.S3_ENDPOINT.replace("localhost", "seaweedfs").replace(
    "127.0.0.1",
    "seaweedfs",
  );

  const fileOutput = new EncodedFileOutput({
    fileType: isAudioOnly ? EncodedFileType.MP3 : EncodedFileType.MP4,
    filepath: input.s3Key,
    output: {
      case: "s3",
      value: new S3Upload({
        accessKey: env.S3_ACCESS_KEY,
        secret: env.S3_SECRET_KEY,
        region: env.S3_REGION,
        bucket: env.S3_BUCKET,
        endpoint: egressS3Endpoint,
        forcePathStyle: true,
      }),
    },
  });

  const info = await egressClient.startRoomCompositeEgress(
    input.roomName,
    { file: fileOutput },
    isAudioOnly ? { audioOnly: true } : undefined,
  );

  return { egressId: info.egressId };
}

export async function stopMeetingRecording(egressId: string): Promise<void> {
  await egressClient.stopEgress(egressId);
}

export async function removeLivekitParticipant(
  roomName: string,
  identity: string,
): Promise<void> {
  try {
    await roomService.removeParticipant(roomName, identity);
  } catch {
    // Участник мог уже выйти из комнаты
  }
}

export async function muteLivekitParticipantAudio(
  roomName: string,
  identity: string,
): Promise<boolean> {
  try {
    const participant = await roomService.getParticipant(roomName, identity);
    let mutedAny = false;
    for (const track of participant.tracks) {
      if (track.type === TrackType.AUDIO && !track.muted) {
        try {
          await roomService.mutePublishedTrack(roomName, identity, track.sid, true);
          mutedAny = true;
        } catch {
          // Трек мог быть уже отпубликован
        }
      }
    }
    return mutedAny;
  } catch {
    // Участник или комната могут отсутствовать в LiveKit
    return false;
  }
}

export interface LivekitRoomParticipantDTO {
  identity: string;
  name: string;
  isExternal: boolean;
  isAiAgent: boolean;
  audioMuted: boolean;
  videoMuted: boolean;
  hasAudioTrack: boolean;
  hasVideoTrack: boolean;
  hasScreenShare: boolean;
  canPublish: boolean;
}

export async function listLivekitParticipants(
  roomName: string,
): Promise<LivekitRoomParticipantDTO[]> {
  try {
    const participants = await roomService.listParticipants(roomName);
    return participants.map((p) => {
      let meta: { isExternal?: boolean; isAiAgent?: boolean } = {};
      if (p.metadata) {
        try {
          meta = JSON.parse(p.metadata) as typeof meta;
        } catch {
          meta = {};
        }
      }
      const audioTracks = p.tracks.filter((t) => t.type === TrackType.AUDIO);
      const videoTracks = p.tracks.filter((t) => t.type === TrackType.VIDEO);
      const hasScreenShare = videoTracks.some((t) => t.source === TrackSource.SCREEN_SHARE);

      return {
        identity: p.identity,
        name: p.name || p.identity,
        isExternal: Boolean(meta.isExternal) || p.identity.startsWith("guest:"),
        isAiAgent: Boolean(meta.isAiAgent) || p.identity.startsWith("agent:"),
        audioMuted: audioTracks.length === 0 || audioTracks.every((t) => t.muted),
        videoMuted: videoTracks.length === 0 || videoTracks.every((t) => t.muted),
        hasAudioTrack: audioTracks.length > 0,
        hasVideoTrack: videoTracks.length > 0,
        hasScreenShare,
        canPublish: p.permission?.canPublish ?? true,
      };
    });
  } catch {
    return [];
  }
}

export async function muteLivekitParticipantVideo(
  roomName: string,
  identity: string,
): Promise<boolean> {
  try {
    const participant = await roomService.getParticipant(roomName, identity);
    let mutedAny = false;
    for (const track of participant.tracks) {
      if (track.type === TrackType.VIDEO && !track.muted) {
        try {
          await roomService.mutePublishedTrack(roomName, identity, track.sid, true);
          mutedAny = true;
        } catch {
          // Трек мог быть уже отпубликован
        }
      }
    }
    return mutedAny;
  } catch {
    return false;
  }
}

export async function updateLivekitParticipantPermissions(
  roomName: string,
  identity: string,
  permissions: { canPublish?: boolean; canPublishData?: boolean },
): Promise<boolean> {
  try {
    const participant = await roomService.getParticipant(roomName, identity);
    const current = participant.permission;
    await roomService.updateParticipant(roomName, identity, {
      permission: {
        canSubscribe: current?.canSubscribe ?? true,
        canPublish: permissions.canPublish ?? current?.canPublish ?? true,
        canPublishData: permissions.canPublishData ?? current?.canPublishData ?? true,
        canPublishSources: current?.canPublishSources ?? [],
        hidden: current?.hidden ?? false,
        recorder: current?.recorder ?? false,
        canUpdateMetadata: current?.canUpdateMetadata ?? false,
        agent: current?.agent ?? false,
      },
    });
    return true;
  } catch {
    return false;
  }
}

export async function deleteLivekitRoom(roomName: string): Promise<void> {
  try {
    await roomService.deleteRoom(roomName);
  } catch {
    // Комната может быть уже закрыта
  }
}

export async function muteAllLivekitAudio(
  roomName: string,
  exceptIdentities?: string | string[],
): Promise<number> {
  const skipSet = new Set<string>(
    Array.isArray(exceptIdentities)
      ? exceptIdentities.filter(Boolean)
      : exceptIdentities
        ? [exceptIdentities]
        : [],
  );
  try {
    const participants = await roomService.listParticipants(roomName);
    let mutedParticipants = 0;

    for (const participant of participants) {
      if (skipSet.has(participant.identity) || participant.identity.startsWith("agent:")) {
        continue;
      }
      let mutedAny = false;
      for (const track of participant.tracks) {
        if (track.type === TrackType.AUDIO && !track.muted) {
          try {
            await roomService.mutePublishedTrack(roomName, participant.identity, track.sid, true);
            mutedAny = true;
          } catch {
            // Трек мог быть уже отпубликован
          }
        }
      }
      if (mutedAny) {
        mutedParticipants += 1;
      }
    }

    return mutedParticipants;
  } catch {
    // Комната может быть еще не открыта в LiveKit
    return 0;
  }
}

export async function receiveLivekitWebhook(body: string, authHeader?: string) {
  return webhookReceiver.receive(body, authHeader);
}
