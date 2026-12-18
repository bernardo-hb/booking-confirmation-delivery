export const GUEST_CHANNEL = Symbol('GUEST_CHANNEL');

export interface GuestDeliveryMessage {
  confirmationCode: string;
  reservationId: string;
  deliveryId: string;
}

export type GuestDeliveryResult = 'received' | 'failed';

/**
 * The only contract between the delivery worker and the guest.
 * 'received' means stored/deduped in the guest inbox; 'failed' means not stored.
 */
export interface GuestChannel {
  deliver(message: GuestDeliveryMessage): Promise<GuestDeliveryResult>;
}

/**
 * Optional capability used by the worker to bind the idempotent ACK operation.
 * The in-process channel calls it when it decides to emit an ACK.
 */
export interface AckCapableGuestChannel extends GuestChannel {
  setAckHandler(handler: (deliveryId: string) => Promise<void>): void;
}

export function isAckCapable(
  channel: GuestChannel,
): channel is AckCapableGuestChannel {
  return (
    typeof (channel as Partial<AckCapableGuestChannel>).setAckHandler ===
    'function'
  );
}
