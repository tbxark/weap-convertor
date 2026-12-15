import type { CompilerPlugin } from '@weapp-convertor/core';

export interface Tier1PluginOptions {
  syncStorage?: boolean;
  pickersAndSliders?: boolean;
  clipboard?: boolean;
  location?: boolean;
  media?: boolean;
  network?: boolean;
}

/**
 * Official opt-in Tier 1 React Native native adapter plugin.
 * Registers native providers for sync storage, sliders/pickers, clipboard,
 * location, media picker, and network status while injecting package dependencies
 * and Expo app.json permissions only when actually used.
 */
export function createReactNativeTier1Plugin(options: Tier1PluginOptions = {}): CompilerPlugin {
  const enableSyncStorage = options.syncStorage ?? true;
  const enablePickers = options.pickersAndSliders ?? true;
  const enableClipboard = options.clipboard ?? true;
  const enableLocation = options.location ?? true;
  const enableMedia = options.media ?? true;
  const enableNetwork = options.network ?? true;

  return {
    name: 'react-native-tier1-native',
    apiVersion: 2,
    setup(api) {
      if (enablePickers) {
        api.registerComponent(
          {
            tag: 'slider',
            rnComponent: 'WxSlider',
            importFrom: '__runtime__/components/tier1',
            dependencies: { '@react-native-community/slider': '^4.5.0' },
            propMap: {
              id: 'nativeID',
              min: 'min',
              max: 'max',
              step: 'step',
              value: 'value',
              disabled: 'disabled',
              activeColor: 'activeColor',
              backgroundColor: 'backgroundColor',
            },
            eventMap: {
              change: 'onChange',
              changing: 'onChanging',
            },
            unsupportedAttrs: ['show-value', 'block-size', 'block-color'],
          },
          { override: true },
        );

        api.registerComponent(
          {
            tag: 'picker',
            rnComponent: 'WxPicker',
            importFrom: '__runtime__/components/tier1',
            dependencies: { '@react-native-picker/picker': '^2.11.0' },
            propMap: {
              id: 'nativeID',
              range: 'range',
              'range-key': 'rangeKey',
              value: 'value',
              disabled: 'disabled',
            },
            eventMap: {
              change: 'onChange',
            },
            unsupportedAttrs: ['mode', 'start', 'end', 'fields', 'bindcolumnchange', 'bindcancel'],
          },
          { override: true },
        );

        api.registerComponent(
          {
            tag: 'picker-view',
            rnComponent: 'WxPickerView',
            importFrom: '__runtime__/components/tier1',
            dependencies: { '@react-native-picker/picker': '^2.11.0' },
            propMap: { id: 'nativeID' },
            unsupportedAttrs: ['value', 'indicator-style', 'indicator-class', 'mask-style'],
          },
          { override: true },
        );

        api.registerComponent(
          {
            tag: 'picker-view-column',
            rnComponent: 'WxPickerViewColumn',
            importFrom: '__runtime__/components/tier1',
            dependencies: { '@react-native-picker/picker': '^2.11.0' },
            propMap: { id: 'nativeID' },
          },
          { override: true },
        );
      }

      if (enableSyncStorage) {
        for (const [name, helperCall] of [
          ['wx.getStorageSync', 'wxGetStorageSync'],
          ['wx.setStorageSync', 'wxSetStorageSync'],
          ['wx.removeStorageSync', 'wxRemoveStorageSync'],
        ] as const) {
          api.registerApi(
            {
              name,
              support: 'adapter',
              capabilities: ['storage.sync'],
              dependencies: { 'react-native-mmkv': '^3.2.0' },
              adapterTemplate: 'adapters/storage-sync',
              helperCall,
            },
            { override: true },
          );
        }
      }

      if (enableClipboard) {
        api.registerApi(
          {
            name: 'wx.setClipboardData',
            support: 'adapter',
            capabilities: ['device.clipboard'],
            dependencies: { 'expo-clipboard': '~7.0.0' },
            adapterTemplate: 'adapters/clipboard',
            helperCall: 'wxSetClipboardData',
          },
          { override: true },
        );
        api.registerApi(
          {
            name: 'wx.getClipboardData',
            support: 'adapter',
            capabilities: ['device.clipboard'],
            dependencies: { 'expo-clipboard': '~7.0.0' },
            adapterTemplate: 'adapters/clipboard',
            helperCall: 'wxGetClipboardData',
          },
          { override: true },
        );
      }

      if (enableLocation) {
        api.registerApi(
          {
            name: 'wx.getLocation',
            support: 'adapter',
            capabilities: ['location'],
            dependencies: { 'expo-location': '~18.0.0' },
            permissions: {
              ios: {
                NSLocationWhenInUseUsageDescription:
                  'Allow location access for MiniProgram location features',
              },
              android: [
                'android.permission.ACCESS_COARSE_LOCATION',
                'android.permission.ACCESS_FINE_LOCATION',
              ],
            },
            adapterTemplate: 'adapters/location',
            helperCall: 'wxGetLocation',
          },
          { override: true },
        );
      }

      if (enableMedia) {
        const mediaPerms = {
          ios: {
            NSPhotoLibraryUsageDescription: 'Allow photo library access to pick images and media',
            NSCameraUsageDescription: 'Allow camera access to capture photos and video',
          },
          android: [
            'android.permission.READ_MEDIA_IMAGES',
            'android.permission.READ_EXTERNAL_STORAGE',
          ],
        };
        api.registerApi(
          {
            name: 'wx.chooseImage',
            support: 'adapter',
            capabilities: ['media.picker'],
            dependencies: { 'expo-image-picker': '~16.0.0' },
            permissions: mediaPerms,
            adapterTemplate: 'adapters/media',
            helperCall: 'wxChooseImage',
          },
          { override: true },
        );
        api.registerApi(
          {
            name: 'wx.chooseMedia',
            support: 'adapter',
            capabilities: ['media.picker'],
            dependencies: { 'expo-image-picker': '~16.0.0' },
            permissions: mediaPerms,
            adapterTemplate: 'adapters/media',
            helperCall: 'wxChooseMedia',
          },
          { override: true },
        );
      }

      if (enableNetwork) {
        api.registerApi(
          {
            name: 'wx.getNetworkType',
            support: 'adapter',
            capabilities: ['device.network'],
            dependencies: { '@react-native-community/netinfo': '^11.4.0' },
            adapterTemplate: 'adapters/network',
            helperCall: 'wxGetNetworkType',
          },
          { override: true },
        );
        api.registerApi(
          {
            name: 'wx.onNetworkStatusChange',
            support: 'adapter',
            capabilities: ['device.network'],
            dependencies: { '@react-native-community/netinfo': '^11.4.0' },
            adapterTemplate: 'adapters/network',
            helperCall: 'wxOnNetworkStatusChange',
          },
          { override: true },
        );
      }
    },
  };
}
