import axios from 'axios';
import { resolveMovaRegion, type MovaCloudOptions } from './mova-region.js';
import { createCipheriv, createHash } from 'node:crypto';

import {
  decodeMovaRooms,
  mergeMovaRoomCleaningSettings,
  type MovaRoom,
} from './mova-map.js';
import {
  createStandardRoomCleaningSelections,
  type MovaRoomCleaningSelection,
} from './mova-cleaning.js';

export type { MovaRoom } from './mova-map.js';

const MOVA_CLOUD = {
  tenantId: '000002',
  authorization: 'Basic bW92YV9hcHA6VjdLb0NoTFc4dkhBQ3FHYg==',
  meta: 'cv=i_829',
  rlcKey: 'gigxlmqwZ]7oWZUF',
  iotComPrefix: '20000',
} as const;

const REQUEST_TIMEOUT_MS = 15_000;
const FALLBACK_SESSION_LIFETIME_MS = 60 * 60 * 1000;
const SESSION_REFRESH_MARGIN_MS = 60_000;
const CUSTOMIZED_CLEANING_CONFIRM_ATTEMPTS = 5;
const CUSTOMIZED_CLEANING_CONFIRM_DELAY_MS = 500;

interface MovaSession {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

export interface MovaDevice {
  id?: string;
  did: string | number;
  model: string;
  customName?: string;
  online?: boolean;
  battery?: number;
  latestStatus?: number;
  deviceInfo?: {
    displayName?: string;
  };
}

export interface MovaVacuumStatus {
  state?: number;
  battery?: number;
  chargingStatus?: number;
  status?: number;
  taskStatus?: number;
  cleaningModeRaw?: number;
  customizedCleaning?: number;
  selfWashBaseStatus?: number;
}

interface MovaDeviceListResponse {
  code?: string | number;
  success?: boolean;
  data?: {
    page?: {
      records?: MovaDevice[];
    };
    data?: {
      page?: {
        records?: MovaDevice[];
      };
    };
  };
}

interface MovaPropertyResult {
  siid?: number;
  piid?: number;
  code?: number;
  value?: unknown;
}

interface MovaCommandResponse {
  code?: number;
  msg?: string;
  data?: {
    result?: MovaPropertyResult[];
  };
}

interface MovaActionInput {
  piid: number;
  value: unknown;
}

interface MovaMapDescriptor {
  object_name?: string;
}

interface MovaDownloadUrlResponse {
  code?: number;
  msg?: string;
  data?: string;
}

interface MovaStoredMapEntry {
  id?: number;
  first?: number;
  map?: string;
  thb?: string;
}

interface MovaStoredMapFile {
  curr_id?: number;
  mapstr?: MovaStoredMapEntry[];
}

export function decodeMovaMapObjectName(
  value: unknown,
): string | undefined {
  if (typeof value === 'string') {
    const trimmedValue = value.trim();

    if (!trimmedValue) {
      return undefined;
    }

    try {
      const decoded = JSON.parse(trimmedValue) as unknown;
      return decodeMovaMapObjectName(decoded);
    } catch {
      return trimmedValue;
    }
  }

  if (Array.isArray(value)) {
    return decodeMovaMapObjectName(value[0]);
  }

  if (value && typeof value === 'object') {
    const descriptor = value as Record<string, unknown>;
    return decodeMovaMapObjectName(
      descriptor.object_name ?? descriptor.obj_name,
    );
  }

  return undefined;
}

export function decodeMovaMapPayload(
  value: unknown,
): string | undefined {
  if (Buffer.isBuffer(value)) {
    return value.toString('utf8').trim() || undefined;
  }

  if (typeof value === 'string') {
    const trimmedValue = value.trim();

    if (!trimmedValue) {
      return undefined;
    }

    if (
      trimmedValue.startsWith('"')
      || trimmedValue.startsWith('{')
    ) {
      try {
        const decoded = JSON.parse(trimmedValue) as unknown;
        return decodeMovaMapPayload(decoded);
      } catch {
        return trimmedValue;
      }
    }

    return trimmedValue;
  }

  if (value && typeof value === 'object') {
    const payload = value as Record<string, unknown>;
    return decodeMovaMapPayload(payload.map ?? payload.data);
  }

  return undefined;
}

const CLEAN_GENIUS_KEY = 'SmartHost';

/**
 * Reads the CleanGenius level (0 = off, 1 = routine, 2 = deep) from the
 * auto-switch settings property (siid 4, piid 50). MOVA reports it either as
 * a JSON list of `{ k, v }` pairs, a single pair, or a plain object.
 */
export function decodeCleanGenius(value: unknown): number | undefined {
  let settings: unknown = value;

  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return undefined;
    }
  }

  const pairs = Array.isArray(settings) ? settings : [settings];

  for (const pair of pairs) {
    if (!pair || typeof pair !== 'object') {
      continue;
    }

    const record = pair as Record<string, unknown>;
    const raw = record.k === CLEAN_GENIUS_KEY
      ? record.v
      : record[CLEAN_GENIUS_KEY];

    if (raw !== undefined) {
      const level = Number(raw);
      return Number.isInteger(level) ? level : undefined;
    }
  }

  return undefined;
}

export class MovaCloud {
  private session: MovaSession = {};
  private sessionRefreshAt = 0;
  private loginInFlight?: Promise<void>;
  private readonly rlcHeader: string;
  private readonly regionSettings: ReturnType<typeof resolveMovaRegion>;

  constructor(
    private readonly username: string,
    private readonly password: string,
    options: MovaCloudOptions = {},
  ) {
    this.regionSettings = resolveMovaRegion(options);
    this.rlcHeader = this.computeRlc();
  }

  private computeRlc(): string {
    const cipher = createCipheriv(
      'aes-128-ecb',
      MOVA_CLOUD.rlcKey,
      null,
    );

    let encrypted = cipher.update(
      `${this.regionSettings.region}|${this.regionSettings.language}|${this.regionSettings.country}`,
      'utf8',
      'hex',
    );
    encrypted += cipher.final('hex');

    return encrypted;
  }

  private getHeaders(): Record<string, string> {
    return {
      'user-agent': 'Dart/3.2 (dart:io)',
      'dreame-meta': MOVA_CLOUD.meta,
      'dreame-rlc': this.rlcHeader,
      'tenant-id': MOVA_CLOUD.tenantId,
      host: this.regionSettings.domain,
      authorization: MOVA_CLOUD.authorization,
      'content-type': 'application/json',
      ...(this.session.access_token
        ? { 'dreame-auth': `bearer ${this.session.access_token}` }
        : {}),
    };
  }

  private getCommandEndpoint(): string {
    return `https://${this.regionSettings.domain}/dreame-iot-com-${
      MOVA_CLOUD.iotComPrefix
    }/device/sendCommand`;
  }

  private isAuthenticationError(error: unknown): boolean {
    if (!axios.isAxiosError(error)) {
      return false;
    }

    const statusCode = error.response?.status;
    return statusCode === 401 || statusCode === 403;
  }

  private async performLogin(): Promise<void> {
    const passwordHash = createHash('md5')
      .update(`${this.password}RAylYC%fmSKp7%Tq`)
      .digest('hex');

    const formData = new URLSearchParams({
      grant_type: 'password',
      scope: 'all',
      platform: 'IOS',
      type: 'account',
      username: this.username,
      password: passwordHash,
      country: this.regionSettings.country,
      lang: this.regionSettings.language,
    });

    const response = await axios.post<MovaSession>(
      `https://${this.regionSettings.domain}/dreame-auth/oauth/token`,
      formData,
      {
        headers: {
          ...this.getHeaders(),
          'content-type': 'application/x-www-form-urlencoded',
          'dreame-auth': 'bearer',
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
    );

    if (!response.data.access_token) {
      throw new Error(
        'The MOVA cloud did not return an access token.',
      );
    }

    const expiresInSeconds = Number(response.data.expires_in);
    const sessionLifetime =
      Number.isFinite(expiresInSeconds)
      && expiresInSeconds > 0
        ? expiresInSeconds * 1000
        : FALLBACK_SESSION_LIFETIME_MS;

    const refreshMargin = Math.min(
      SESSION_REFRESH_MARGIN_MS,
      Math.floor(sessionLifetime / 10),
    );

    this.session = response.data;
    this.sessionRefreshAt =
      Date.now() + sessionLifetime - refreshMargin;
  }

  async login(): Promise<void> {
    if (this.loginInFlight) {
      await this.loginInFlight;
      return;
    }

    const loginAttempt = this.performLogin();
    this.loginInFlight = loginAttempt;

    try {
      await loginAttempt;
    } finally {
      if (this.loginInFlight === loginAttempt) {
        this.loginInFlight = undefined;
      }
    }
  }

  private async ensureAuthenticated(): Promise<void> {
    if (
      this.session.access_token
      && Date.now() < this.sessionRefreshAt
    ) {
      return;
    }

    await this.login();
  }

  private async postAuthenticated<T>(
    url: string,
    data: unknown,
    retryAuthentication = true,
  ): Promise<T> {
    await this.ensureAuthenticated();

    try {
      const response = await axios.post<T>(
        url,
        data,
        {
          headers: this.getHeaders(),
          timeout: REQUEST_TIMEOUT_MS,
        },
      );

      return response.data;
    } catch (error: unknown) {
      if (
        retryAuthentication
        && this.isAuthenticationError(error)
      ) {
        this.session = {};
        this.sessionRefreshAt = 0;

        await this.login();

        return this.postAuthenticated<T>(
          url,
          data,
          false,
        );
      }

      throw error;
    }
  }

  async getDevices(): Promise<MovaDevice[]> {
    const response =
      await this.postAuthenticated<MovaDeviceListResponse>(
        `https://${this.regionSettings.domain}/dreame-user-iot/iotuserbind/device/listV2`,
        {
          sharedStatus: 1,
          current: 1,
          size: 100,
          lang: this.regionSettings.language,
          timestamp: Date.now(),
        },
      );

    const records =
      response.data?.page?.records
      ?? response.data?.data?.page?.records;

    if (!Array.isArray(records)) {
      throw new Error(
        `The MOVA cloud did not return a device list. Code: ${
          response.code ?? 'unknown'
        }`,
      );
    }

    return records;
  }

  async getVacuumStatus(
    did: string | number,
  ): Promise<MovaVacuumStatus> {
    const requestId = Math.floor(Math.random() * 9000) + 1000;
    const requestedProperties = [
      { siid: 2, piid: 1 },
      { siid: 3, piid: 1 },
      { siid: 3, piid: 2 },
      { siid: 4, piid: 1 },
      { siid: 4, piid: 7 },
      { siid: 4, piid: 23 },
      { siid: 4, piid: 25 },
      { siid: 4, piid: 26 },
    ];

    const response =
      await this.postAuthenticated<MovaCommandResponse>(
        this.getCommandEndpoint(),
        {
          did,
          id: requestId,
          data: {
            did,
            id: requestId,
            method: 'get_properties',
            params: requestedProperties.map(
              ({ siid, piid }) => ({
                did,
                siid,
                piid,
                code: 0,
                updateTime: 0,
              }),
            ),
            from: 'XXXXXX',
          },
        },
      );

    if (response.code !== 0) {
      throw new Error(
        `MOVA status request failed. Code: ${
          response.code ?? 'unknown'
        }${response.msg ? ` – ${response.msg}` : ''}`,
      );
    }

    const results = response.data?.result;

    if (!Array.isArray(results)) {
      throw new Error(
        'The MOVA cloud did not return status values.',
      );
    }

    const readNumber = (
      siid: number,
      piid: number,
    ): number | undefined => {
      const property = results.find(
        result => result.siid === siid && result.piid === piid,
      );

      if (
        !property
        || (
          property.code !== undefined
          && property.code !== 0
        )
      ) {
        return undefined;
      }

      const value = Number(property.value);
      return Number.isFinite(value) ? value : undefined;
    };

    const statusSnapshot: MovaVacuumStatus = {
      state: readNumber(2, 1),
      battery: readNumber(3, 1),
      chargingStatus: readNumber(3, 2),
      status: readNumber(4, 1),
      taskStatus: readNumber(4, 7),
      cleaningModeRaw: readNumber(4, 23),
      selfWashBaseStatus: readNumber(4, 25),
      customizedCleaning: readNumber(4, 26),
    };

    if (
      statusSnapshot.state === undefined
      && statusSnapshot.status === undefined
      && statusSnapshot.chargingStatus === undefined
    ) {
      throw new Error(
        'The MOVA cloud did not return a usable operational state.',
      );
    }

    return statusSnapshot;
  }

  async getRooms(device: MovaDevice): Promise<MovaRoom[]> {
    const requestId = Math.floor(Math.random() * 9000) + 1000;
    const response =
      await this.postAuthenticated<MovaCommandResponse>(
        this.getCommandEndpoint(),
        {
          did: device.did,
          id: requestId,
          data: {
            did: device.did,
            id: requestId,
            method: 'get_properties',
            params: [
              {
                did: device.did,
                siid: 6,
                piid: 8,
                code: 0,
                updateTime: 0,
              },
            ],
            from: 'XXXXXX',
          },
        },
      );

    const mapProperty = response.data?.result?.[0];

    if (
      response.code !== 0
      || (
        mapProperty?.code !== undefined
        && mapProperty.code !== 0
      )
    ) {
      throw new Error(
        `Could not read the MOVA map list. Code: ${
          mapProperty?.code
          ?? response.code
          ?? 'unknown'
        }`,
      );
    }

    let mapDescriptor: MovaMapDescriptor;

    try {
      mapDescriptor =
        typeof mapProperty?.value === 'string'
          ? JSON.parse(mapProperty.value) as MovaMapDescriptor
          : mapProperty?.value as MovaMapDescriptor;
    } catch {
      throw new Error(
        'The MOVA map list contains invalid data.',
      );
    }

    if (!mapDescriptor?.object_name) {
      throw new Error(
        'The MOVA map list contains no file reference.',
      );
    }

    const downloadUrl =
      await this.postAuthenticated<MovaDownloadUrlResponse>(
        `https://${this.regionSettings.domain}/dreame-user-iot/iotfile/getDownloadUrl`,
        {
          did: device.did,
          model: device.model,
          filename: mapDescriptor.object_name,
          region: this.regionSettings.region,
        },
      );

    if (downloadUrl.code !== 0 || !downloadUrl.data) {
      throw new Error(
        `Could not prepare the MOVA map download. Code: ${
          downloadUrl.code ?? 'unknown'
        }${downloadUrl.msg ? ` – ${downloadUrl.msg}` : ''}`,
      );
    }

    const downloaded = await axios.get<MovaStoredMapFile | string>(
      downloadUrl.data,
      {
        timeout: REQUEST_TIMEOUT_MS,
      },
    );

    let mapFile: MovaStoredMapFile;

    try {
      mapFile = typeof downloaded.data === 'string'
        ? JSON.parse(downloaded.data) as MovaStoredMapFile
        : downloaded.data;
    } catch {
      throw new Error(
        'The saved MOVA map contains invalid data.',
      );
    }

    const mapEntries = mapFile.mapstr;

    if (!Array.isArray(mapEntries) || mapEntries.length === 0) {
      throw new Error(
        'The saved MOVA map contains no map entries.',
      );
    }

    const preferredMap = mapEntries.find(
      entry => entry.id === mapFile.curr_id,
    ) ?? mapEntries.find(
      entry => entry.first === 0 || entry.id === 0,
    ) ?? mapEntries[0];
    const encodedMap = preferredMap.thb ?? preferredMap.map;

    if (!encodedMap) {
      throw new Error(
        'The saved MOVA map contains no room map.',
      );
    }

    const rooms = decodeMovaRooms(encodedMap);

    if (rooms.length === 0) {
      throw new Error(
        'No rooms detected in the MOVA map.',
      );
    }

    return rooms;
  }

  async getRoomsWithCleaningSettings(
    device: MovaDevice,
  ): Promise<MovaRoom[]> {
    const storedRooms = await this.getRooms(device);
    const requestId = Math.floor(Math.random() * 9000) + 1000;
    const response =
      await this.postAuthenticated<MovaCommandResponse>(
        this.getCommandEndpoint(),
        {
          did: device.did,
          id: requestId,
          data: {
            did: device.did,
            id: requestId,
            method: 'get_properties',
            params: [
              {
                did: device.did,
                siid: 6,
                piid: 3,
                code: 0,
                updateTime: 0,
              },
            ],
            from: 'XXXXXX',
          },
        },
      );

    const currentMapProperty = response.data?.result?.find(
      result => result.siid === 6 && result.piid === 3,
    ) ?? response.data?.result?.[0];

    if (
      response.code !== 0
      || (
        currentMapProperty?.code !== undefined
        && currentMapProperty.code !== 0
      )
    ) {
      throw new Error(
        `Could not read the active MOVA map. Code: ${
          currentMapProperty?.code
          ?? response.code
          ?? 'unknown'
        }`,
      );
    }

    const mapObjectReference = decodeMovaMapObjectName(
      currentMapProperty?.value,
    );
    const mapObjectName = mapObjectReference
      ?.split(',', 1)[0]
      ?.trim();

    if (!mapObjectName) {
      throw new Error(
        'The active MOVA map contains no file reference.',
      );
    }

    const downloadUrl =
      await this.postAuthenticated<MovaDownloadUrlResponse>(
        `https://${this.regionSettings.domain}/dreame-user-iot/iotfile/getDownloadUrl`,
        {
          did: device.did,
          model: device.model,
          filename: mapObjectName,
          region: this.regionSettings.region,
        },
      );

    if (downloadUrl.code !== 0 || !downloadUrl.data) {
      throw new Error(
        `Could not prepare the active MOVA map download. Code: ${
          downloadUrl.code ?? 'unknown'
        }${downloadUrl.msg ? ` – ${downloadUrl.msg}` : ''}`,
      );
    }

    const downloaded = await axios.get<unknown>(
      downloadUrl.data,
      {
        timeout: REQUEST_TIMEOUT_MS,
      },
    );
    const encodedMap = decodeMovaMapPayload(downloaded.data);

    if (!encodedMap) {
      throw new Error(
        'The active MOVA map contains no room map.',
      );
    }

    let currentRooms: MovaRoom[];

    try {
      currentRooms = decodeMovaRooms(encodedMap);
    } catch (error: unknown) {
      const message = error instanceof Error
        ? error.message
        : String(error);

      throw new Error(
        `Could not decode the active MOVA map: ${message}`,
      );
    }

    if (currentRooms.length === 0) {
      throw new Error(
        'No rooms detected in the active MOVA map.',
      );
    }

    return mergeMovaRoomCleaningSettings(
      storedRooms,
      currentRooms,
    );
  }

  private async sendAction(
    did: string | number,
    siid: number,
    aiid: number,
    input: MovaActionInput[] = [],
  ): Promise<void> {
    const requestId = Math.floor(Math.random() * 9000) + 1000;

    const response =
      await this.postAuthenticated<MovaCommandResponse>(
        this.getCommandEndpoint(),
        {
          did,
          id: requestId,
          data: {
            did,
            id: requestId,
            method: 'action',
            params: {
              did,
              siid,
              aiid,
              in: input,
            },
            from: 'XXXXXX',
          },
        },
      );

    const resultCode = response.data?.result?.[0]?.code;

    if (
      response.code !== 0
      || (resultCode !== undefined && resultCode !== 0)
    ) {
      throw new Error(
        `MOVA command failed. Code: ${
          resultCode
          ?? response.code
          ?? 'unknown'
        }${response.msg ? ` – ${response.msg}` : ''}`,
      );
    }
  }

  private async setDeviceProperty(
    did: string | number,
    siid: number,
    piid: number,
    value: unknown,
    errorDescription: string,
  ): Promise<void> {
    const requestId = Math.floor(Math.random() * 9000) + 1000;

    const response =
      await this.postAuthenticated<MovaCommandResponse>(
        this.getCommandEndpoint(),
        {
          did,
          id: requestId,
          data: {
            did,
            id: requestId,
            method: 'set_properties',
            params: [
              {
                did,
                siid,
                piid,
                value,
              },
            ],
            from: 'XXXXXX',
          },
        },
      );

    const resultCode = response.data?.result?.[0]?.code;

    if (
      response.code !== 0
      || (resultCode !== undefined && resultCode !== 0)
    ) {
      throw new Error(
        `${errorDescription}. Code: ${
          resultCode
          ?? response.code
          ?? 'unknown'
        }${response.msg ? ` – ${response.msg}` : ''}`,
      );
    }
  }

  async getCleanGenius(
    did: string | number,
  ): Promise<number | undefined> {
    const requestId = Math.floor(Math.random() * 9000) + 1000;

    const response =
      await this.postAuthenticated<MovaCommandResponse>(
        this.getCommandEndpoint(),
        {
          did,
          id: requestId,
          data: {
            did,
            id: requestId,
            method: 'get_properties',
            params: [
              {
                did,
                siid: 4,
                piid: 50,
                code: 0,
                updateTime: 0,
              },
            ],
            from: 'XXXXXX',
          },
        },
      );

    const property = response.data?.result?.find(
      result => result.siid === 4 && result.piid === 50,
    );

    if (response.code !== 0) {
      throw new Error(
        `Could not read CleanGenius. Code: ${
          response.code ?? 'unknown'
        }${response.msg ? ` – ${response.msg}` : ''}`,
      );
    }

    // Models without auto-switch settings return no value or an error code.
    if (
      !property
      || (property.code !== undefined && property.code !== 0)
    ) {
      return undefined;
    }

    return decodeCleanGenius(property.value);
  }

  async setCleanGenius(
    did: string | number,
    level: number,
  ): Promise<void> {
    await this.setDeviceProperty(
      did,
      4,
      50,
      JSON.stringify({ k: CLEAN_GENIUS_KEY, v: level }),
      'Could not change CleanGenius',
    );
  }

  async startCleaning(did: string | number): Promise<void> {
    await this.sendAction(did, 2, 1);
  }

  async startRoomCleaning(
    did: string | number,
    roomIds: readonly number[],
    selections?: readonly MovaRoomCleaningSelection[],
  ): Promise<void> {
    const selects = selections
      ? selections.map(selection => [...selection])
      : createStandardRoomCleaningSelections(roomIds)
        .map(selection => [...selection]);

    await this.sendAction(
      did,
      4,
      1,
      [
        { piid: 1, value: 18 },
        {
          piid: 10,
          value: JSON.stringify({ selects }),
        },
      ],
    );
  }

  async pauseCleaning(did: string | number): Promise<void> {
    await this.sendAction(did, 2, 2);
  }

  async returnToDock(did: string | number): Promise<void> {
    await this.sendAction(did, 3, 1);
  }

  async setCustomizedCleaning(
    did: string | number,
    enabled: boolean,
  ): Promise<void> {
    await this.setDeviceProperty(
      did,
      4,
      26,
      enabled ? 1 : 0,
      'Could not toggle customized room cleaning',
    );
  }

  async waitForCustomizedCleaning(
    did: string | number,
    enabled: boolean,
  ): Promise<void> {
    const expectedValue = enabled ? 1 : 0;

    for (
      let attempt = 1;
      attempt <= CUSTOMIZED_CLEANING_CONFIRM_ATTEMPTS;
      attempt += 1
    ) {
      if (attempt > 1) {
        await new Promise<void>(resolve => {
          setTimeout(resolve, CUSTOMIZED_CLEANING_CONFIRM_DELAY_MS);
        });
      }

      const status = await this.getVacuumStatus(did);

      if (status.customizedCleaning === expectedValue) {
        return;
      }
    }

    throw new Error(
      enabled
        ? 'The robot did not confirm automatic room cleaning in time.'
        : 'The robot did not confirm the uniform cleaning mode in time.',
    );
  }

  async setCleaningMode(
    did: string | number,
    mode: number,
  ): Promise<void> {
    if (![0, 1, 2, 3].includes(mode)) {
      throw new Error(
        `Unsupported cleaning mode: ${mode}`,
      );
    }

    const getRequestId =
      Math.floor(Math.random() * 9000) + 1000;

    const getResponse =
      await this.postAuthenticated<MovaCommandResponse>(
        this.getCommandEndpoint(),
        {
          did,
          id: getRequestId,
          data: {
            did,
            id: getRequestId,
            method: 'get_properties',
            params: [
              {
                did,
                siid: 4,
                piid: 23,
                code: 0,
                updateTime: 0,
              },
            ],
            from: 'XXXXXX',
          },
        },
      );

    const currentProperty =
      getResponse.data?.result?.find(
        result => result.siid === 4 && result.piid === 23,
      )
      ?? getResponse.data?.result?.[0];

    if (
      getResponse.code !== 0
      || (
        currentProperty?.code !== undefined
        && currentProperty.code !== 0
      )
    ) {
      throw new Error(
        `Could not read the current cleaning mode. Code: ${
          currentProperty?.code
          ?? getResponse.code
          ?? 'unknown'
        }`,
      );
    }

    const rawValue = Number(currentProperty?.value);

    if (!Number.isInteger(rawValue)) {
      throw new Error(
        'The MOVA cloud did not return a valid cleaning mode.',
      );
    }

    const wireMode =
      mode === 0
        ? 2
        : mode === 1
          ? 1
          : mode === 2
            ? 0
            : 3;

    const encodedValue =
      ((rawValue & ~3) | (wireMode & 3)) >>> 0;

    await this.setDeviceProperty(
      did,
      4,
      23,
      encodedValue,
      'Could not set the cleaning mode',
    );
  }

  isAuthenticated(): boolean {
    return Boolean(
      this.session.access_token
      && Date.now() < this.sessionRefreshAt,
    );
  }
}
