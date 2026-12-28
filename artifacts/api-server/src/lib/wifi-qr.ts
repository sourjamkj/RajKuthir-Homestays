import QRCode from "qrcode";

import { wifiQrText } from "./stay-pack-rules";

/** Scan-to-join for the guest pages, or null while no password is saved. Made from the saved value on every load, so a changed password changes the QR. */
export async function wifiQrSvg(info: { wifiSsid: string; wifiPassword: string }): Promise<string | null> {
  if (!info.wifiPassword) return null;
  return QRCode.toString(wifiQrText(info.wifiSsid, info.wifiPassword), { type: "svg", errorCorrectionLevel: "M", margin: 1 });
}
