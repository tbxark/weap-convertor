import { getRuntimeTemplate, type RuntimeTemplateId } from '@weapp-convertor/runtime';
import type { ApiRule, CompileOptions, CompilerPlugin } from '@weapp-convertor/core';

import { BUILTIN_API_RULES } from './registry.js';
export function nativeCapabilities(options: CompileOptions): CompilerPlugin {
  const enabled = (id: string) => options.capabilities?.[id] !== false;
  return {
    name: 'react-native-providers',
    apiVersion: 2,
    setup(api) {
      for (const rule of Object.values(BUILTIN_API_RULES)) api.registerApi(rule);
      function register(
        template: RuntimeTemplateId,
        capability: string,
        names: string[],
        permissions?: ApiRule['permissions'],
      ) {
        const { dependencies } = getRuntimeTemplate(template);
        for (const method of names) {
          const helperCall =
            method === 'env.USER_DATA_PATH'
              ? 'USER_DATA_PATH'
              : 'wx' + method[0]!.toUpperCase() + method.slice(1);
          api.registerApi(
            {
              name: 'wx.' + method,
              helperCall,
              capabilities: [capability],
              support: 'adapter',
              adapterTemplate: template,
              dependencies,
              ...(permissions ? { permissions } : {}),
            },
            { override: true },
          );
        }
      }
      register('adapters/animation', 'motion', ['createAnimation']);
      register('adapters/transfer', 'filesystem', [
        'getFileSystemManager',
        'env.USER_DATA_PATH',
        'downloadFile',
        'uploadFile',
        'saveFile',
      ]);
      register('adapters/storage', 'storage.sync', [
        'getStorageSync',
        'setStorageSync',
        'removeStorageSync',
      ]);
      register('adapters/clipboard', 'device.clipboard', ['setClipboardData', 'getClipboardData']);
      register('adapters/network', 'device.network', ['getNetworkType', 'onNetworkStatusChange']);
      register('adapters/location', 'location', ['getLocation'], {
        ios: {
          NSLocationWhenInUseUsageDescription:
            'Allow location access for MiniProgram location features',
        },
        android: [
          'android.permission.ACCESS_COARSE_LOCATION',
          'android.permission.ACCESS_FINE_LOCATION',
        ],
      });
      if (enabled('media')) {
        register('adapters/media', 'media.picker', ['chooseImage', 'chooseMedia', 'chooseVideo'], {
          ios: {
            NSPhotoLibraryUsageDescription: 'Allow photo library access to pick images and media',
          },
          android: [
            'android.permission.READ_MEDIA_IMAGES',
            'android.permission.READ_EXTERNAL_STORAGE',
          ],
        });
        register('adapters/media-save', 'media.library', ['saveImageToPhotosAlbum'], {
          ios: {
            NSPhotoLibraryAddUsageDescription: 'Allow saving photos to your photo library',
          },
          android: [
            'android.permission.READ_MEDIA_IMAGES',
            'android.permission.READ_EXTERNAL_STORAGE',
          ],
        });
      }

      if (enabled('audio')) {
        register('adapters/audio', 'media.audio', ['createInnerAudioContext']);
      }

      if (enabled('video')) {
        api.registerComponent(
          {
            tag: 'video',
            rnComponent: 'WxVideo',
            importFrom: '__runtime__/components/video',
            dependencies: getRuntimeTemplate('components/video').dependencies,
            propMap: {
              id: 'nativeID',
              src: 'src',
              autoplay: 'autoplay',
              loop: 'loop',
              muted: 'muted',
              controls: 'controls',
              poster: 'poster',
              'object-fit': 'objectFit',
            },
            eventMap: {
              play: 'onPlay',
              pause: 'onPause',
              ended: 'onEnded',
              error: 'onError',
            },
            unsupportedAttrs: ['danmu-list', 'danmu-btn', 'enable-danmu'],
          },
          { override: true },
        );
      }

      if (enabled('webview')) {
        api.registerComponent(
          {
            tag: 'web-view',
            rnComponent: 'WxWebView',
            importFrom: '__runtime__/components/webview',
            dependencies: getRuntimeTemplate('components/webview').dependencies,
            propMap: {
              id: 'nativeID',
              src: 'src',
            },
            eventMap: {
              message: 'onMessage',
              load: 'onLoad',
              error: 'onError',
            },
          },
          { override: true },
        );
      }

      if (enabled('controls')) {
        api.registerComponent(
          {
            tag: 'slider',
            rnComponent: 'WxSlider',
            importFrom: '__runtime__/components/slider',
            dependencies: getRuntimeTemplate('components/slider').dependencies,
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
            dependencies: getRuntimeTemplate('components/picker').dependencies,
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
            dependencies: getRuntimeTemplate('components/picker').dependencies,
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
            dependencies: getRuntimeTemplate('components/picker').dependencies,
            propMap: { id: 'nativeID' },
          },
          { override: true },
        );
      }
    },
  };
}
