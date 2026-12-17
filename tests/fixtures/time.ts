import { type Operation, resource } from "effection";

/** The process's wall clock, moved by hand. */
export interface ShiftedTime {
  /** Make the wall clock read `at` (epoch milliseconds) now; it runs on from there. */
  set(at: number): void;
}

/**
 * Shift the whole process's wall clock (`Date.now()` and `new Date()`) for the caller's scope, so
 * every party in it (the agents, their KRAM, the dates on the messages they sign, the devices and
 * the kernel loops) sees the same time move at once. Timers keep real time: nothing fires early,
 * and minutes of protocol time pass in an instant. Restored when the scope ends.
 */
export function useShiftedTime(): Operation<ShiftedTime> {
  return resource<ShiftedTime>(function* (provide) {
    const Real = globalThis.Date;
    let offset = 0;
    class Shifted extends Real {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [Real.now() + offset]) as [string]));
      }
      static override now() {
        return Real.now() + offset;
      }
    }
    globalThis.Date = Shifted as DateConstructor;
    try {
      yield* provide({
        set(at) {
          offset = at - Real.now();
        },
      });
    } finally {
      globalThis.Date = Real;
    }
  });
}
