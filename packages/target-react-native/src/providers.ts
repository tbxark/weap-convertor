import type { CompileOptions, CompilerPlugin } from '@weapp-convertor/core';

import { BUILTIN_API_RULES } from './registry.js';
export function nativeCapabilities(options: CompileOptions): CompilerPlugin {
  const enabled = (id: string) => options.capabilities?.[id] !== false;
  const enableSyncStorage = enabled('storage'),
    enablePickers = enabled('controls'),
    enableClipboard = enabled('clipboard'),
    enableLocation = enabled('location'),
    enableMedia = enabled('media'),
    enableNetwork = enabled('network');
  return {
    name: 'react-native-providers',
    apiVersion: 2,
    setup(api) {
      for (const rule of Object.values(BUILTIN_API_RULES)) api.registerApi(rule);
      api.registerApi(
        {
          name: 'wx.createAnimation',
          helperCall: 'wxCreateAnimation',
          support: 'adapter',
          capabilities: ['motion'],
          adapterTemplate: 'adapters/animation',
          dependencies: { 'react-native-reanimated': '4.7.1', 'react-native-worklets': '0.13.0' },
        },
        { override: true },
      );
      const fileDeps: Record<string, string> =
        options.profile === 'expo'
          ? { 'expo-file-system': '~58.0.18' }
          : { 'react-native-fs': '2.20.0' };
      for (const [name, helperCall] of [
        ['wx.getFileSystemManager', 'wxGetFileSystemManager'],
        ['wx.env.USER_DATA_PATH', 'USER_DATA_PATH'],
        ['wx.downloadFile', 'wxDownloadFile'],
        ['wx.uploadFile', 'wxUploadFile'],
      ] as const) {
        api.registerApi(
          {
            name,
            helperCall,
            support: enabled('filesystem') ? 'adapter' : 'manual',
            capabilities: ['filesystem'],
            dependencies: enabled('filesystem') ? fileDeps : {},
            adapterTemplate: 'adapters/transfer',
          },
          { override: true },
        );
      }

      if (enablePickers) {
        api.registerComponent(
          {
            tag: 'slider',
            rnComponent: 'WxSlider',
            importFrom: '__runtime__/components/slider',
            dependencies: { '@react-native-community/slider': '5.2.1' },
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
            importFrom: '__runtime__/components/picker',
            dependencies: { '@react-native-picker/picker': '2.11.4' },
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
            importFrom: '__runtime__/components/picker',
            dependencies: { '@react-native-picker/picker': '2.11.4' },
            propMap: { id: 'nativeID' },
            unsupportedAttrs: ['value', 'indicator-style', 'indicator-class', 'mask-style'],
          },
          { override: true },
        );

        api.registerComponent(
          {
            tag: 'picker-view-column',
            rnComponent: 'WxPickerViewColumn',
            importFrom: '__runtime__/components/picker',
            dependencies: { '@react-native-picker/picker': '2.11.4' },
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
            dependencies:
              options.profile === 'expo'
                ? { 'expo-clipboard': '~58.0.4' }
                : { '@react-native-clipboard/clipboard': '1.17.2' },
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
            dependencies:
              options.profile === 'expo'
                ? { 'expo-clipboard': '~58.0.4' }
                : { '@react-native-clipboard/clipboard': '1.17.2' },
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
            dependencies:
              options.profile === 'expo'
                ? { 'expo-location': '~58.0.24' }
                : { '@react-native-community/geolocation': '3.4.0' },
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
            dependencies:
              options.profile === 'expo'
                ? { 'expo-image-picker': '~58.0.10' }
                : { 'react-native-image-picker': '8.3.0' },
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
            dependencies:
              options.profile === 'expo'
                ? { 'expo-image-picker': '~58.0.10' }
                : { 'react-native-image-picker': '8.3.0' },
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
            dependencies: { '@react-native-community/netinfo': '12.0.1' },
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
            dependencies: { '@react-native-community/netinfo': '12.0.1' },
            adapterTemplate: 'adapters/network',
            helperCall: 'wxOnNetworkStatusChange',
          },
          { override: true },
        );
      }
    },
  };
}
