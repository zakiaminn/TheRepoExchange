"use client";

import { useEffect, useEffectEvent, useState, type ComponentProps } from "react";
import type { ConfirmTradeModal } from "@/components/ConfirmTradeModal";
import { Toast, type ToastMessage } from "@/components/Toast";
import { ORDER } from "@/lib/copy";

type Ticket = typeof ConfirmTradeModal;

// kept while moving between pages
let loaded: Ticket | null = null;

// the order ticket, in a file of its own that `load` starts getting, so it's here before the first
// click. an order that comes sooner opens when the file arrives. if it can't be loaded the order is
// dropped with a message, and the next one tries again
export function OrderTicket({ load, ...props }: ComponentProps<Ticket> & { load: boolean }) {
  const [Ticket, setTicket] = useState<Ticket | null>(() => loaded);
  const [message, setMessage] = useState<ToastMessage>(null);
  const waiting = props.trade !== null;

  const onFail = useEffectEvent(() => {
    if (!waiting) return;
    props.onCancel();
    setMessage({ text: ORDER.notLoaded, type: "error" });
  });

  useEffect(() => {
    if (Ticket || !(load || waiting)) return;
    let current = true;
    import("@/components/ConfirmTradeModal").then(
      (file) => {
        loaded = file.ConfirmTradeModal;
        if (current) setTicket(() => file.ConfirmTradeModal);
      },
      () => {
        if (current) onFail();
      }
    );
    return () => {
      current = false;
    };
  }, [Ticket, load, waiting]);

  return (
    <>
      {Ticket && <Ticket {...props} />}
      <Toast message={message} />
    </>
  );
}
