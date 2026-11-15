import type { MovaRoom } from './mova-map.js';

export type MovaRoomCleaningSelection = readonly [
  roomId: number,
  cleaningTimes: number,
  suctionLevel: number,
  waterVolume: number,
  order: number,
];

export interface MovaRoomCleaningPlan {
  rooms: MovaRoom[];
  selects: MovaRoomCleaningSelection[];
  description: string;
}

function getRoomCleaningModeLabel(mode: number): string {
  if (mode === 0) {
    return 'Vacuum';
  }

  if (mode === 1) {
    return 'Mop';
  }

  if (mode === 2) {
    return 'Vacuum and mop';
  }

  if (mode === 3) {
    return 'Mop after vacuuming';
  }

  return `Mode ${mode}`;
}

export function createCustomizedRoomCleaningPlan(
  rooms: readonly MovaRoom[],
  selectedRoomIds: readonly number[],
): MovaRoomCleaningPlan {
  const roomById = new Map(rooms.map(room => [room.id, room]));
  const uniqueRoomIds = [...new Set(selectedRoomIds)]
    .filter(roomId => Number.isInteger(roomId) && roomId > 0);

  if (uniqueRoomIds.length === 0) {
    throw new Error(
      'No valid room selected for automatic room cleaning.',
    );
  }

  const selectedRooms = uniqueRoomIds.map(roomId => {
    const room = roomById.get(roomId);

    if (!room) {
      throw new Error(
        `Room ${roomId} no longer exists in the current MOVA map.`,
      );
    }

    return room;
  });

  const roomsWithoutSettings = selectedRooms
    .filter(room => room.cleaningSettings?.cleaningMode === undefined)
    .map(room => room.name);

  if (roomsWithoutSettings.length > 0) {
    throw new Error(
      `Rooms ${roomsWithoutSettings.join(', ')} are missing reliable individual `
      + 'room settings. Set the cleaning mode for these rooms in the '
      + 'MOVA app and try starting again.',
    );
  }

  const selects = selectedRooms.map(
    (room, index): MovaRoomCleaningSelection => {
      const settings = room.cleaningSettings!;

      return [
        room.id,
        settings.cleaningTimes,
        settings.suctionLevel,
        settings.waterVolume,
        index + 1,
      ];
    },
  );

  const description = selectedRooms
    .map(room => {
      const mode = room.cleaningSettings!.cleaningMode!;
      return `${room.name}: ${getRoomCleaningModeLabel(mode)}`;
    })
    .join(', ');

  return {
    rooms: selectedRooms,
    selects,
    description,
  };
}

export function createStandardRoomCleaningSelections(
  roomIds: readonly number[],
): MovaRoomCleaningSelection[] {
  const uniqueRoomIds = [...new Set(roomIds)]
    .filter(roomId => Number.isInteger(roomId) && roomId > 0);

  if (uniqueRoomIds.length === 0) {
    throw new Error(
      'No valid room selected for room cleaning.',
    );
  }

  return uniqueRoomIds.map(
    (roomId, index) => [roomId, 1, 0, 0, index + 1],
  );
}
