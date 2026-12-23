import { useEffect, useRef } from "react";

const POLL_MS = 5 * 60 * 1000;
const RETRY_MS = 30 * 1000;

// keeps the prices on a page current. they change once an hour, so it calls `load` straight
// away, every five minutes while the tab is visible, and when someone comes back to the tab.
// `load` returns whether it worked, and if it didn't it's called again after 30 seconds.
// nothing runs while `on` is false, and a new `key` starts over
export function usePriceRefresh(
  load: () => Promise<boolean>,
  { on = true, key = "" }: { on?: boolean; key?: string } = {}
) {
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });

  useEffect(() => {
    if (!on) return;
    let timer: number | undefined;
    let stopped = false;
    const run = async () => {
      window.clearTimeout(timer);
      const ok = await latest.current();
      window.clearTimeout(timer); // another run can have started in the meantime
      if (!stopped && !document.hidden) timer = window.setTimeout(run, ok ? POLL_MS : RETRY_MS);
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) run();
    };
    run();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [on, key]);
}
