import { action, type Operation } from "effection";

/** The sending end of a connection. */
export interface Outlet<T> {
  /** Put `ip` on the connection; suspends while the connection is full. */
  send(ip: T): Operation<void>;
}

/** The receiving end of a connection. */
export interface Inlet<T> {
  /** The oldest IP on the connection; suspends while it is empty. */
  receive(): Operation<T>;
}

/** Both ends of one connection. */
export interface Connection<T> {
  inlet: Inlet<T>;
  outlet: Outlet<T>;
}

interface WaitingSender<T> {
  ip: T;
  sent: () => void;
}

/**
 * A bounded FIFO between components: at most `capacity` IPs wait on it, and a sender suspends
 * while it is full. IPs leave in the order they were sent, and suspended senders are admitted in
 * the order they arrived. A halted sender's IP is never delivered; a halted receiver takes
 * nothing off the connection.
 *
 * effection 3.6's `createQueue` is unbounded, which would let a fast producer run ahead of its
 * consumers without limit; this is the one bounded primitive the networks use.
 */
export function connection<T>(capacity: number): Connection<T> {
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new Error("A connection holds at least one IP");
  }
  const buffer: T[] = [];
  const senders: WaitingSender<T>[] = [];
  const receivers: ((ip: T) => void)[] = [];

  /** Move the oldest waiting sender's IP into the buffer, if there is room for it. */
  function admitSender() {
    if (buffer.length >= capacity) return;
    const next = senders.shift();
    if (!next) return;
    buffer.push(next.ip);
    next.sent();
  }

  const outlet: Outlet<T> = {
    send(ip) {
      return action<void>((resolve) => {
        const receiver = receivers.shift();
        if (receiver) {
          receiver(ip);
          resolve();
          return () => {};
        }
        if (buffer.length < capacity && senders.length === 0) {
          buffer.push(ip);
          resolve();
          return () => {};
        }
        const waiting: WaitingSender<T> = { ip, sent: () => resolve() };
        senders.push(waiting);
        return () => {
          const at = senders.indexOf(waiting);
          if (at >= 0) senders.splice(at, 1);
        };
      });
    },
  };

  const inlet: Inlet<T> = {
    receive() {
      return action<T>((resolve) => {
        if (buffer.length > 0) {
          const ip = buffer.shift()!;
          admitSender();
          resolve(ip);
          return () => {};
        }
        const sender = senders.shift();
        if (sender) {
          sender.sent();
          resolve(sender.ip);
          return () => {};
        }
        receivers.push(resolve);
        return () => {
          const at = receivers.indexOf(resolve);
          if (at >= 0) receivers.splice(at, 1);
        };
      });
    },
  };

  return { inlet, outlet };
}
