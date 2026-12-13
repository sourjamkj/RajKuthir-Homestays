/**
 * Taking an ID photo with the camera inside the pre-arrival page, and the
 * DigiLocker help text. The photo then goes through checkIdPhoto like any
 * chosen file, so blur, darkness and size are judged the same way.
 */

/** Rear camera, as sharp as the phone offers; no microphone. */
export const CAMERA_CONSTRAINTS = {
  audio: false,
  video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
} as const;

/** Browsers give a live camera only on HTTPS (or localhost) and only through getUserMedia. */
export function canUseLiveCamera(env: { isSecureContext?: boolean; mediaDevices?: { getUserMedia?: unknown } | undefined }): boolean {
  return Boolean(env.isSecureContext) && typeof env.mediaDevices?.getUserMedia === 'function';
}

/** What to tell the guest when the camera will not start, by the browser's error name. */
export function cameraErrorMessage(name: string | undefined): string {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera access is blocked for this page. Allow the camera in your browser settings, or use your phone camera below.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found on this device. Choose a photo or PDF of the ID instead.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is busy in another app. Close that app and try again, or use your phone camera below.';
    default:
      return 'The camera could not start here. Use your phone camera below, or choose a photo or PDF.';
  }
}

export const DIGILOCKER_URL = 'https://www.digilocker.gov.in/';

export const DIGILOCKER_STEPS = [
  'Open the DigiLocker app, or digilocker.gov.in, and sign in',
  'Under Issued Documents, open the ID you want to use for this guest',
  'Download it to your phone as a PDF',
  'Come back to this page and tap "Choose file" in that guest\'s first box, then pick the PDF. One PDF covers the front and back',
  'The PDF must be under 4 MB and must open without a password. If it asks for a password, take photos of the card instead',
];
