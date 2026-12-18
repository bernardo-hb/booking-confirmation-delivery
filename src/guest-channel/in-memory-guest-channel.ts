import type { GuestMode } from '../config/app-config';
import type { JsonLogger } from '../common/logging/json-logger';
import type { UnitOfWork } from '../storage/unit-of-work';
import type { GuestMessage } from '../storage/state.schema';
import type {
  AckCapableGuestChannel,
  GuestDeliveryMessage,
  GuestDeliveryResult,
} from './guest-channel.types';

/**
 * In-process guest channel. The inbox is persisted in the state file through
 * the unit of work; failure-policy counters are process-local and used by tests.
 */
export class InMemoryGuestChannel implements AckCapableGuestChannel {
  private failNextCount = 0;
  private dropNextAcksCount = 0;
  private offlineUntil: number | null = null;
  private ackHandler?: (deliveryId: string) => Promise<void>;

  constructor(
    private readonly mode: GuestMode,
    private readonly uow: UnitOfWork,
    private readonly logger?: JsonLogger,
  ) {}

  setAckHandler(handler: (deliveryId: string) => Promise<void>): void {
    this.ackHandler = handler;
  }

  /** Next n deliver() calls return 'failed' without storing the message. */
  failNext(n: number): void {
    this.assertCount(n, 'failNext');
    this.failNextCount = n;
  }

  /** Next n accepted messages in auto mode are stored but emit no ACK. */
  dropNextAcks(n: number): void {
    this.assertCount(n, 'dropNextAcks');
    this.dropNextAcksCount = n;
  }

  /** Every deliver() call fails until the window (ms from now) has passed. */
  offlineFor(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error('offlineFor(ms) requires a non-negative number');
    }
    this.offlineUntil = Date.now() + ms;
  }

  clearPolicy(): void {
    this.failNextCount = 0;
    this.dropNextAcksCount = 0;
    this.offlineUntil = null;
  }

  getPolicyState(): {
    failNext: number;
    dropNextAcks: number;
    offline: boolean;
  } {
    return {
      failNext: this.failNextCount,
      dropNextAcks: this.dropNextAcksCount,
      offline: this.offlineUntil !== null && Date.now() < this.offlineUntil,
    };
  }

  async deliver(message: GuestDeliveryMessage): Promise<GuestDeliveryResult> {
    const now = Date.now();
    if (this.offlineUntil !== null) {
      if (now < this.offlineUntil) {
        return 'failed';
      }
      this.offlineUntil = null;
    }
    if (this.failNextCount > 0) {
      this.failNextCount -= 1;
      return 'failed';
    }

    let duplicate = false;
    let receiptCount = 1;
    await this.uow.run((draft) => {
      const existing = draft.guestInbox[message.deliveryId];
      if (existing) {
        existing.receiptCount += 1;
        duplicate = true;
        receiptCount = existing.receiptCount;
        return;
      }
      draft.guestInbox[message.deliveryId] = {
        deliveryId: message.deliveryId,
        confirmationCode: message.confirmationCode,
        reservationId: message.reservationId,
        receivedAt: new Date().toISOString(),
        receiptCount: 1,
      };
    });
    this.logger?.info('guest.message.stored', {
      event: 'guest.message.stored',
      deliveryId: message.deliveryId,
      duplicate,
      receiptCount,
    });

    if (this.mode === 'auto') {
      if (this.dropNextAcksCount > 0) {
        this.dropNextAcksCount -= 1;
      } else if (this.ackHandler) {
        try {
          await this.ackHandler(message.deliveryId);
        } catch (error) {
          // The message is already stored; treat a failed ACK as a dropped ACK.
          this.logger?.warn('guest.ack_failed', {
            event: 'guest.ack_failed',
            deliveryId: message.deliveryId,
            reason: error instanceof Error ? error.message : 'unknown',
          });
        }
      }
    }

    return 'received';
  }

  async listMessages(): Promise<GuestMessage[]> {
    return this.uow.read((state) =>
      Object.values(state.guestInbox).sort((a, b) =>
        a.receivedAt === b.receivedAt
          ? a.deliveryId.localeCompare(b.deliveryId)
          : a.receivedAt.localeCompare(b.receivedAt),
      ),
    );
  }

  async getMessage(deliveryId: string): Promise<GuestMessage | undefined> {
    return this.uow.read((state) => state.guestInbox[deliveryId]);
  }

  private assertCount(n: number, method: string): void {
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`${method}(n) requires a non-negative integer`);
    }
  }
}
