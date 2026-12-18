import { Injectable } from '@nestjs/common';
import { AppError } from '../common/errors/app-error';
import { UnitOfWork } from '../storage/unit-of-work';

export interface HealthResponse {
  status: 'ok';
  uptimeSeconds: number;
  storage: { readable: true };
  deliveries: { pending: number; dead: number };
}

@Injectable()
export class HealthService {
  constructor(private readonly uow: UnitOfWork) {}

  async check(): Promise<HealthResponse> {
    try {
      const deliveries = await this.uow.read((state) => {
        let pending = 0;
        let dead = 0;
        for (const delivery of Object.values(state.deliveries)) {
          if (delivery.state === 'PENDING') {
            pending += 1;
          } else if (delivery.state === 'DEAD') {
            dead += 1;
          }
        }
        return { pending, dead };
      });
      return {
        status: 'ok',
        uptimeSeconds: Math.round(process.uptime() * 1000) / 1000,
        storage: { readable: true },
        deliveries,
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError('INTERNAL_ERROR', 'Health check failed', undefined, {
        cause: error,
      });
    }
  }
}
