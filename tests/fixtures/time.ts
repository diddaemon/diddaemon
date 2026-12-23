import { type Operation, resource } from "effection";
import type { RuntimeClock } from "keri-ts/runtime";

/** The process's wall clock, moved by hand. */
export interface ShiftedTime {
  /** Make the wall clock read `at` (epoch milliseconds) now; it runs on from there. */
  set(at: number): void;
}

/**
 * Shift the whole process's wall clock (`Date.now()` and `new Date()`) for the caller's scope, so
 * every party in it (the agents, their KRAM, the dates on the messages they sign, the devices and
 * the kernel loops) sees the same time move at once, and minutes of protocol time pass in an
 * instant. Timers keep real time, so nothing fires early, except those of {@link deviceClock}: a
 * keri-ts worker sleeps on one timer until its next due time, and what came due while the time
 * moved must happen. Restored when the scope ends.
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
          for (const timer of [...timers]) timer.arm();
        },
      });
    } finally {
      globalThis.Date = Real;
    }
  });
}

/** One pending timer of {@link deviceClock}. */
interface DeviceTimer {
  /** Start, or start again, the real timer for the time left until it is due. */
  arm(): void;
  cancel(): void;
}

const timers = new Set<DeviceTimer>();

/**
 * The clock the tests' devices give keri-ts: the system's, whose pending timers follow the wall
 * clock when a test moves it ({@link useShiftedTime}).
 */
export const deviceClock: RuntimeClock = {
  now: () => Date.now(),
  setTimeout(callback, ms) {
    const dueAt = Date.now() + ms;
    let real: ReturnType<typeof setTimeout> | undefined;
    const timer: DeviceTimer = {
      arm() {
        clearTimeout(real);
        real = setTimeout(() => {
          timers.delete(timer);
          callback();
        }, Math.max(0, dueAt - Date.now()));
      },
      cancel() {
        clearTimeout(real);
        timers.delete(timer);
      },
    };
    timers.add(timer);
    timer.arm();
    return timer;
  },
  clearTimeout: (timer) => (timer as DeviceTimer).cancel(),
};
