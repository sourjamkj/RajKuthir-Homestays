import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canUseLiveCamera, cameraErrorMessage } from './id-camera.ts';

test('the live camera needs HTTPS and getUserMedia', () => {
  const getUserMedia = () => undefined;
  assert.equal(canUseLiveCamera({ isSecureContext: true, mediaDevices: { getUserMedia } }), true);
  assert.equal(canUseLiveCamera({ isSecureContext: false, mediaDevices: { getUserMedia } }), false);
  assert.equal(canUseLiveCamera({ isSecureContext: true, mediaDevices: undefined }), false);
  assert.equal(canUseLiveCamera({ isSecureContext: true, mediaDevices: {} }), false);
});

test('a blocked camera tells the guest how to allow it', () => {
  assert.match(cameraErrorMessage('NotAllowedError'), /Allow the camera/);
  assert.match(cameraErrorMessage('SecurityError'), /Allow the camera/);
});

test('no camera points the guest to a file instead', () => {
  assert.match(cameraErrorMessage('NotFoundError'), /Choose a photo or PDF/);
});

test('a busy or unknown camera error still leaves a way forward', () => {
  assert.match(cameraErrorMessage('NotReadableError'), /another app/);
  assert.match(cameraErrorMessage(undefined), /phone camera below/);
});
