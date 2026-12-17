import type {
  Delivery,
  DeliveryRole,
  DeliveryStore,
  NewDelivery,
} from "../../../src/core/ports/deliveries.ts";
import type { MemoryState } from "./state.ts";

/** The deliveries outbox over the memory engine's state. */
export class MemoryDeliveryStore implements DeliveryStore {
  constructor(private readonly state: MemoryState) {}

  enqueue(delivery: NewDelivery): Promise<boolean> {
    if (this.#find(delivery.operation, delivery.role)) return Promise.resolve(false);
    this.state.deliveries.push({
      ...delivery,
      seq: this.state.deliverySeq++,
      attempts: 0,
      lastError: null,
    });
    return Promise.resolve(true);
  }

  due(now: Date, limit: number): Promise<Delivery[]> {
    const due = this.state.deliveries.filter((d) => d.notBefore <= now);
    due.sort((a, b) => a.notBefore.getTime() - b.notBefore.getTime() || a.seq - b.seq);
    return Promise.resolve(due.slice(0, limit));
  }

  of(operation: string): Promise<Delivery[]> {
    return Promise.resolve(this.state.deliveries.filter((d) => d.operation === operation));
  }

  failed(
    operation: string,
    role: DeliveryRole,
    error: string,
    notBefore: Date,
  ): Promise<boolean> {
    const delivery = this.#find(operation, role);
    if (!delivery) return Promise.resolve(false);
    delivery.attempts += 1;
    delivery.lastError = error;
    delivery.notBefore = notBefore;
    return Promise.resolve(true);
  }

  delivered(operation: string, role: DeliveryRole): Promise<boolean> {
    const delivery = this.#find(operation, role);
    if (!delivery) return Promise.resolve(false);
    this.state.deliveries = this.state.deliveries.filter((d) => d !== delivery);
    return Promise.resolve(true);
  }

  dropFor(operation: string): Promise<number> {
    const kept = this.state.deliveries.filter((d) => d.operation !== operation);
    const dropped = this.state.deliveries.length - kept.length;
    this.state.deliveries = kept;
    return Promise.resolve(dropped);
  }

  #find(operation: string, role: DeliveryRole): Delivery | undefined {
    return this.state.deliveries.find((d) => d.operation === operation && d.role === role);
  }
}
