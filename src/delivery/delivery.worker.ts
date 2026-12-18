import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { AppConfig } from '../config/app-config';
import { APP_CONFIG } from '../common/common.tokens';
import { AppError } from '../common/errors/app-error';
import { JsonLogger } from '../common/logging/json-logger';
import { runWithRequestId } from '../common/logging/request-context';
import {
  GUEST_CHANNEL,
  isAckCapable,
  type GuestChannel,
  type GuestDeliveryMessage,
  type GuestDeliveryResult,
} from '../guest-channel/guest-channel.types';
import type { DeliveryState } from '../storage/state.schema';
import { UnitOfWork } from '../storage/unit-of-work';
import { computeBackoffDelayMs } from './backoff';
import { DeliveryService } from './delivery.service';

type ClaimResult =
  | { kind: 'skip' }
  | { kind: 'dead' }
  | {
      kind: 'deliver';
      attemptToken: string;
      attemptNumber: number;
      message: GuestDeliveryMessage;
    };

interface FinalizeResult {
  state: DeliveryState;
  dead: boolean;
}

/**
 * Sequential polling worker: claim an attempt in one UoW, call the guest
 * channel outside any lock, then finalize in a second UoW guarded by the
 * attempt token. ACKED and DEAD are never claimed.
 */
@Injectable()
export class DeliveryWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private currentTick: Promise<void> | undefined;
  private stopped = true;

  constructor(
    @Inject(GUEST_CHANNEL) private readonly channel: GuestChannel,
    private readonly uow: UnitOfWork,
    private readonly deliveryService: DeliveryService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: JsonLogger,
  ) {}

  onApplicationBootstrap(): void {
    if (isAckCapable(this.channel)) {
      this.channel.setAckHandler(async (deliveryId: string) => {
        await this.deliveryService.ack(deliveryId);
      });
    }
    if (!this.config.deliveryWorkerEnabled) {
      this.logger.info('delivery.worker.disabled', {
        event: 'delivery.worker.disabled',
      });
      return;
    }
    this.stopped = false;
    this.logger.info('delivery.worker.started', {
      event: 'delivery.worker.started',
      pollIntervalMs: this.config.deliveryPollIntervalMs,
      maxDeliveryAttempts: this.config.maxDeliveryAttempts ?? 'unlimited',
      ackTimeoutMs: this.config.deliveryAckTimeoutMs,
      guestMode: this.config.guestMode,
    });
    this.scheduleTick(0);
  }

  async onModuleDestroy(): Promise<void> {
    const wasRunning = !this.stopped;
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const hadInFlightTick = this.currentTick !== undefined;
    if (this.currentTick) {
      await this.currentTick;
    }
    if (wasRunning) {
      this.logger.info('delivery.worker.stopped', {
        event: 'delivery.worker.stopped',
        drainedInFlightTick: hadInFlightTick,
      });
    }
  }

  private scheduleTick(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.currentTick = this.runTick()
        .catch((error: unknown) => {
          this.logger.error('delivery.worker.tick_failed', {
            event: 'delivery.worker.tick_failed',
            reason: error instanceof Error ? error.message : 'unknown',
            ...(error instanceof Error && error.stack
              ? { stack: error.stack }
              : {}),
          });
        })
        .finally(() => {
          this.currentTick = undefined;
          if (!this.stopped) {
            this.scheduleTick(this.config.deliveryPollIntervalMs);
          }
        });
    }, delayMs);
  }

  private async runTick(): Promise<void> {
    const nowMs = Date.now();
    const dueIds = await this.uow.read((state) =>
      Object.values(state.deliveries)
        .filter(
          (delivery) =>
            (delivery.state === 'PENDING' || delivery.state === 'SENT') &&
            Date.parse(delivery.nextAttemptAt) <= nowMs,
        )
        .sort(
          (a, b) =>
            Date.parse(a.nextAttemptAt) - Date.parse(b.nextAttemptAt) ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id),
        )
        .map((delivery) => delivery.id),
    );

    for (const deliveryId of dueIds) {
      if (this.stopped) {
        break;
      }
      await this.processDelivery(deliveryId);
    }
  }

  private async processDelivery(deliveryId: string): Promise<void> {
    const workerRequestId = `wrk_${randomUUID()}`;
    await runWithRequestId(workerRequestId, async () => {
      try {
        const claim = await this.claimAttempt(deliveryId);
        if (claim.kind === 'skip') {
          return;
        }
        if (claim.kind === 'dead') {
          this.logger.warn('delivery.dead', {
            event: 'delivery.dead',
            deliveryId,
            reason: 'MAX_ATTEMPTS_EXHAUSTED',
          });
          return;
        }

        let outcome: GuestDeliveryResult;
        try {
          outcome = await this.channel.deliver(claim.message);
        } catch (error) {
          outcome = 'failed';
          this.logger.error('delivery.channel_error', {
            event: 'delivery.channel_error',
            deliveryId,
            attempt: claim.attemptNumber,
            reason: error instanceof Error ? error.message : 'unknown',
          });
        }

        const finalized = await this.finalizeAttempt(
          deliveryId,
          claim.attemptToken,
          outcome,
        );

        this.logger.info('delivery.attempt.finished', {
          event: 'delivery.attempt.finished',
          deliveryId,
          attempt: claim.attemptNumber,
          outcome,
          state: finalized.state,
        });
        if (finalized.dead) {
          this.logger.warn('delivery.dead', {
            event: 'delivery.dead',
            deliveryId,
            reason: 'MAX_ATTEMPTS_EXHAUSTED',
          });
        }
      } catch (error) {
        // A failing delivery/attempt must never crash the worker loop.
        this.logger.error('delivery.attempt.failed', {
          event: 'delivery.attempt.failed',
          deliveryId,
          code: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
          reason: error instanceof Error ? error.message : 'unknown',
          ...(error instanceof Error && error.stack
            ? { stack: error.stack }
            : {}),
        });
      }
    });
  }

  private async claimAttempt(deliveryId: string): Promise<ClaimResult> {
    return this.uow.run((draft) => {
      const delivery = draft.deliveries[deliveryId];
      if (!delivery) {
        return { kind: 'skip' };
      }
      const nowMs = Date.now();
      if (
        (delivery.state !== 'PENDING' && delivery.state !== 'SENT') ||
        Date.parse(delivery.nextAttemptAt) > nowMs
      ) {
        return { kind: 'skip' };
      }
      const now = new Date(nowMs).toISOString();

      if (
        delivery.maxAttempts !== null &&
        delivery.attempts >= delivery.maxAttempts
      ) {
        delivery.state = 'DEAD';
        delivery.deadAt = now;
        delivery.updatedAt = now;
        delivery.attemptToken = null;
        delivery.lastError = delivery.lastError ?? 'MAX_ATTEMPTS_EXHAUSTED';
        return { kind: 'dead' };
      }

      const booking = draft.bookings[delivery.bookingId];
      if (!booking) {
        throw new AppError(
          'INTERNAL_ERROR',
          'Delivery references a missing booking',
        );
      }

      const attemptToken = randomUUID();
      delivery.attempts += 1;
      delivery.state = 'SENT';
      delivery.attemptToken = attemptToken;
      delivery.lastAttemptAt = now;
      delivery.updatedAt = now;
      delivery.lastError = null;
      delivery.nextAttemptAt = new Date(
        nowMs + this.config.deliveryAckTimeoutMs,
      ).toISOString();

      return {
        kind: 'deliver',
        attemptToken,
        attemptNumber: delivery.attempts,
        message: {
          confirmationCode: booking.confirmationCode,
          reservationId: booking.reservationId,
          deliveryId: delivery.id,
        },
      };
    });
  }

  private async finalizeAttempt(
    deliveryId: string,
    attemptToken: string,
    outcome: GuestDeliveryResult,
  ): Promise<FinalizeResult> {
    return this.uow.run((draft) => {
      const delivery = draft.deliveries[deliveryId];
      if (!delivery) {
        return { state: 'DEAD', dead: false };
      }
      // An ACK or a newer attempt won the race: never overwrite it.
      if (delivery.state !== 'SENT' || delivery.attemptToken !== attemptToken) {
        return { state: delivery.state, dead: false };
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      delivery.updatedAt = now;
      delivery.attemptToken = null;

      if (outcome === 'failed') {
        delivery.lastError = 'GUEST_CHANNEL_FAILED';
        if (
          delivery.maxAttempts !== null &&
          delivery.attempts >= delivery.maxAttempts
        ) {
          delivery.state = 'DEAD';
          delivery.deadAt = now;
          delivery.lastError = 'MAX_ATTEMPTS_EXHAUSTED';
          return { state: 'DEAD', dead: true };
        }
        delivery.state = 'PENDING';
        const delay = computeBackoffDelayMs(
          delivery.attempts,
          this.config.deliveryBackoffBaseMs,
          this.config.deliveryBackoffMaxMs,
        );
        delivery.nextAttemptAt = new Date(nowMs + delay).toISOString();
        return { state: 'PENDING', dead: false };
      }

      // Received without an ACK: stay SENT and wait for an ACK or re-delivery.
      delivery.nextAttemptAt = new Date(
        nowMs + this.config.deliveryAckTimeoutMs,
      ).toISOString();
      return { state: delivery.state, dead: false };
    });
  }
}
