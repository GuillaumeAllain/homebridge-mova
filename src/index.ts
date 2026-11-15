import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge';

import type { MovaDevice } from './mova-cloud.js';
import { MovaCloud } from './mova-cloud.js';
import { registerMovaMatterVacuum } from './mova-matter.js';
import {
  createPresetRoomCleaningSelections,
  getPresetModeLabel,
  parseMovaCleaningPresets,
  type MovaCleaningPreset,
} from './mova-presets.js';

const PLUGIN_NAME = 'homebridge-mova';
const PLATFORM_NAME = 'MovaVacuum';

class MovaVacuumPlatform implements DynamicPlatformPlugin {
  private readonly cloudReady: Promise<void>;
  private readonly cachedPresetAccessories: PlatformAccessory[] = [];
  private cloud?: MovaCloud;
  private selectedDevice?: MovaDevice;
  private presetCommandRunning = false;

  constructor(
    private readonly log: Logging,
    private readonly config: PlatformConfig,
    private readonly api: API,
  ) {
    this.log.info('Starting MOVA plugin');
    this.cloudReady = this.connectToCloud();

    this.api.on('didFinishLaunching', () => {
      void this.launchAccessories();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    if (typeof accessory.context.movaPresetId === 'string') {
      this.cachedPresetAccessories.push(accessory);
      return;
    }

    this.log.debug(
      `Removing obsolete HAP accessory: ${accessory.displayName}.`,
    );

    this.api.unregisterPlatformAccessories(
      PLUGIN_NAME,
      PLATFORM_NAME,
      [accessory],
    );
  }

  private async launchAccessories(): Promise<void> {
    await this.cloudReady;
    await this.synchronizePresetAccessories();
    await this.publishMatterVacuum();
  }

  private async connectToCloud(): Promise<void> {
    const username =
      typeof this.config.username === 'string'
        ? this.config.username.trim()
        : '';

    const password =
      typeof this.config.password === 'string'
        ? this.config.password
        : '';

    if (!username || !password) {
      this.log.warn(
        'MOVA login skipped: email address or password missing.',
      );
      return;
    }

    try {
      this.cloud = new MovaCloud(username, password, {
        region: this.config.region,
        country: this.config.country,
      });
      this.log.info('Connecting to the MOVA cloud …');
      await this.cloud.login();

      if (this.cloud.isAuthenticated()) {
        this.log.info(
          'Connected to the MOVA cloud.',
        );
      }

      const devices = await this.cloud.getDevices();

      if (devices.length === 0) {
        this.log.warn(
          'No devices found in the MOVA account.',
        );
        return;
      }

      this.log.info(
        `${devices.length} MOVA device(s) found in the account.`,
      );

      const selectedDevice = devices.find(
        (device) =>
          device.model === 'mova.vacuum.r9504a'
          || device.model === 'mova.vacuum.r5732a'
          || device.model === 'mova.vacuum.r2491a',
      );

      if (!selectedDevice) {
        this.log.warn(
          'No supported MOVA vacuum found in the account.',
        );
        return;
      }

      this.selectedDevice = selectedDevice;

      const selectedName =
        selectedDevice.customName?.trim()
        || selectedDevice.deviceInfo?.displayName?.trim()
        || (selectedDevice.model === 'mova.vacuum.r2491a'
          ? 'MOVA P10 Pro Ultra'
          : 'MOVA E40 Ultra');

      this.log.info(
        `MOVA vacuum selected: ${selectedName}.`,
      );

      for (const device of devices) {
        const name =
          device.customName?.trim()
          || device.deviceInfo?.displayName?.trim()
          || 'Unnamed device';

        this.log.info(
          `MOVA device found: ${name} – model ${device.model}`,
        );
      }
    } catch (error: unknown) {
      const message =
        error instanceof Error
          ? error.message
          : String(error);

      this.log.error(`MOVA cloud error: ${message}`);
    }
  }

  private async publishMatterVacuum(): Promise<void> {
    if (!this.cloud || !this.selectedDevice) {
      this.log.warn(
        'Cannot publish the Matter vacuum without a MOVA connection.',
      );
      return;
    }

    try {
      await registerMovaMatterVacuum(
        this.api,
        this.log,
        this.cloud,
        this.selectedDevice,
      );
    } catch (error: unknown) {
      const message =
        error instanceof Error
          ? error.message
          : String(error);

      this.log.error(
        `Could not publish the Matter vacuum: ${message}`,
      );
    }
  }

  private async synchronizePresetAccessories(): Promise<void> {
    const configuredPresets = parseMovaCleaningPresets(
      this.config.presets,
    );

    if (configuredPresets.length === 0) {
      if (this.cachedPresetAccessories.length > 0) {
        this.api.unregisterPlatformAccessories(
          PLUGIN_NAME,
          PLATFORM_NAME,
          this.cachedPresetAccessories,
        );
      }

      return;
    }

    if (!this.cloud || !this.selectedDevice) {
      this.log.warn(
        'Cannot publish cleaning presets without a MOVA connection.',
      );
      return;
    }

    const currentRoomIds = new Set<number>();

    try {
      const currentRooms = await this.cloud.getRooms(this.selectedDevice);

      for (const room of currentRooms) {
        currentRoomIds.add(room.id);
      }
    } catch (error: unknown) {
      const message = error instanceof Error
        ? error.message
        : String(error);

      this.log.warn(
        `Could not check preset rooms at startup: ${message}`,
      );
    }

    const activeAccessoryUuids = new Set<string>();

    for (const preset of configuredPresets) {
      const missingRoomNames = currentRoomIds.size > 0
        ? preset.rooms
          .filter(room => !currentRoomIds.has(room.roomId))
          .map(room => room.roomName)
        : [];

      if (missingRoomNames.length > 0) {
        this.log.warn(
          `Preset „${preset.name}“ contains rooms that no longer exist: ${
            missingRoomNames.join(', ')
          }.`,
        );
      }

      const uuid = this.api.hap.uuid.generate(
        `${PLUGIN_NAME}:${String(this.selectedDevice.did)}:preset:${preset.id}`,
      );
      activeAccessoryUuids.add(uuid);

      let accessory = this.cachedPresetAccessories.find(
        cachedAccessory => cachedAccessory.UUID === uuid,
      );

      if (!accessory) {
        accessory = new this.api.platformAccessory(
          preset.name,
          uuid,
          this.api.hap.Categories.SWITCH,
        );
        accessory.context.movaPresetId = preset.id;

        this.api.registerPlatformAccessories(
          PLUGIN_NAME,
          PLATFORM_NAME,
          [accessory],
        );
      }

      accessory.displayName = preset.name;
      accessory.context.movaPresetId = preset.id;

      accessory
        .getService(this.api.hap.Service.AccessoryInformation)
        ?.setCharacteristic(
          this.api.hap.Characteristic.Manufacturer,
          'MOVA',
        )
        .setCharacteristic(
          this.api.hap.Characteristic.Model,
          `${this.selectedDevice.model} Preset`,
        )
        .setCharacteristic(
          this.api.hap.Characteristic.SerialNumber,
          `${String(this.selectedDevice.did)}-${preset.id}`,
        );

      const switchService = accessory.getService(
        this.api.hap.Service.Switch,
      ) ?? accessory.addService(
        this.api.hap.Service.Switch,
        preset.name,
      );

      switchService.setCharacteristic(
        this.api.hap.Characteristic.Name,
        preset.name,
      );

      switchService
        .getCharacteristic(this.api.hap.Characteristic.On)
        .onGet(() => false)
        .onSet(async value => {
          if (!value) {
            return;
          }

          try {
            await this.runCleaningPreset(preset);
          } finally {
            switchService.updateCharacteristic(
              this.api.hap.Characteristic.On,
              false,
            );
          }
        });

      this.api.updatePlatformAccessories([accessory]);
    }

    const staleAccessories = this.cachedPresetAccessories.filter(
      accessory => !activeAccessoryUuids.has(accessory.UUID),
    );

    if (staleAccessories.length > 0) {
      this.api.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        staleAccessories,
      );
    }

    this.log.info(
      `${configuredPresets.length} MOVA cleaning preset(s) published for Apple Home.`,
    );

    const bridgeConfiguration = this.config._bridge;

    if (
      bridgeConfiguration
      && typeof bridgeConfiguration === 'object'
      && 'hap' in bridgeConfiguration
      && bridgeConfiguration.hap
      && typeof bridgeConfiguration.hap === 'object'
      && 'enabled' in bridgeConfiguration.hap
      && bridgeConfiguration.hap.enabled === false
    ) {
      this.log.warn(
        'Preset buttons require HAP. Enable HAP for the MOVA child bridge and pair its HomeKit code in addition to the Matter vacuum.',
      );
    }
  }

  private async runCleaningPreset(
    preset: MovaCleaningPreset,
  ): Promise<void> {
    if (!this.cloud || !this.selectedDevice) {
      throw new Error(
        'Cannot start the cleaning preset without a MOVA connection.',
      );
    }

    if (this.presetCommandRunning) {
      throw new Error(
        'Another MOVA cleaning preset is already starting.',
      );
    }

    this.presetCommandRunning = true;

    const roomNames = preset.rooms
      .map(room => room.roomName)
      .join(', ');

    try {
      this.log.info(
        `Preset command: „${preset.name}“ (${roomNames}; ${
          getPresetModeLabel(preset.mode)
        }) …`,
      );

      if (preset.mode === 'automatic') {
        await this.cloud.setCustomizedCleaning(
          this.selectedDevice.did,
          true,
        );
        await this.cloud.waitForCustomizedCleaning(
          this.selectedDevice.did,
          true,
        );
      } else {
        await this.cloud.setCustomizedCleaning(
          this.selectedDevice.did,
          false,
        );
        await this.cloud.setCleaningMode(
          this.selectedDevice.did,
          preset.mode,
        );
        await this.cloud.waitForCustomizedCleaning(
          this.selectedDevice.did,
          false,
        );
      }

      await this.cloud.startRoomCleaning(
        this.selectedDevice.did,
        preset.rooms.map(room => room.roomId),
        createPresetRoomCleaningSelections(preset),
      );

      this.log.info(
        `Preset command succeeded: „${preset.name}“.`,
      );
    } catch (error: unknown) {
      const message = error instanceof Error
        ? error.message
        : String(error);

      this.log.error(
        `Preset command failed: „${preset.name}“ – ${message}`,
      );
      throw error;
    } finally {
      this.presetCommandRunning = false;
    }
  }
}

export default (api: API): void => {
  api.registerPlatform(
    PLUGIN_NAME,
    PLATFORM_NAME,
    MovaVacuumPlatform,
  );
};
