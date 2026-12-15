import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

// Page-level primary actions belong to the workspace header, so pages portal
// them into the shell's topbar instead of opening their own action row.
type Slot = { node: HTMLElement | null; setNode: (node: HTMLElement | null) => void };

const SlotContext = createContext<Slot | null>(null);

export function PageActionsProvider({ children }: { children: ReactNode }) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ node, setNode }), [node]);
  return <SlotContext.Provider value={value}>{children}</SlotContext.Provider>;
}

export function PageActionsSlot() {
  const slot = useContext(SlotContext);
  return <div className="page-actions" ref={slot?.setNode} />;
}

export function PageActions({ children }: { children: ReactNode }) {
  const slot = useContext(SlotContext);
  if (!slot?.node) {
    return null;
  }
  return createPortal(children, slot.node);
}