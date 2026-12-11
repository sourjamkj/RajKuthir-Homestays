/**
 * In-process pub/sub for real-time WhatsApp CRM SSE updates.
 * Every DB write (inbound webhook, Hermes outbound mirror, owner reply,
 * delivery status update, CRM edit, AI queue change) emits here so the
 * admin inbox updates immediately without polling delay.
 */

import { EventEmitter } from "node:events";

export type WaInboxEvent = {
  type: "message" | "status" | "conversation" | "queue" | "outbox";
  phone?: string;
  at: string;
};

const bus = new EventEmitter();
bus.setMaxListeners(100);

export function emitWaInboxEvent(type: WaInboxEvent["type"], phone?: string): void {
  const ev: WaInboxEvent = { type, ...(phone ? { phone } : {}), at: new Date().toISOString() };
  bus.emit("wa", ev);
}

export function subscribeWaInboxEvents(listener: (ev: WaInboxEvent) => void): () => void {
  bus.on("wa", listener);
  return () => {
    bus.off("wa", listener);
  };
}
