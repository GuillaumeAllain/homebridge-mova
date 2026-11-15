import {
  HomebridgePluginUiServer,
  RequestError,
} from '@homebridge/plugin-ui-utils';

import { MovaCloud } from '../dist/mova-cloud.js';

const SUPPORTED_MODELS = new Set([
  'mova.vacuum.r9504a',
  'mova.vacuum.r5732a',
  'mova.vacuum.r2491a',
]);

class MovaUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();

    this.onRequest(
      '/discover-rooms',
      this.discoverRooms.bind(this),
    );

    this.ready();
  }

  async discoverRooms(payload) {
    const username = typeof payload?.username === 'string'
      ? payload.username.trim()
      : '';
    const password = typeof payload?.password === 'string'
      ? payload.password
      : '';

    if (!username || !password) {
      throw new RequestError(
        'Please enter your MOVA email address and password first.',
        { status: 400 },
      );
    }

    try {
      const cloud = new MovaCloud(username, password, {
        region: payload?.region,
        country: payload?.country,
      });
      await cloud.login();

      const devices = await cloud.getDevices();
      const device = devices.find(candidate =>
        SUPPORTED_MODELS.has(candidate.model));

      if (!device) {
        throw new Error(
          'No supported MOVA vacuum found in the account.',
        );
      }

      const rooms = await cloud.getRooms(device);

      return {
        device: {
          did: String(device.did),
          model: device.model,
          name: device.customName?.trim()
            || device.deviceInfo?.displayName?.trim()
            || (device.model === 'mova.vacuum.r2491a'
              ? 'MOVA P10 Pro Ultra'
              : 'MOVA E40 Ultra'),
        },
        rooms: rooms.map(room => ({
          id: room.id,
          name: room.name,
          mapId: room.mapId,
        })),
      };
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : String(error);

      throw new RequestError(
        `Could not load MOVA rooms: ${message}`,
        { status: 400 },
      );
    }
  }
}

new MovaUiServer();
