import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { platformActive, platformLink } from "@/lib/config";

export interface ProductLink {
  id: "rag" | "agentbuilder";
  label: string;
  href: string;
}

/** The two products of the platform; with `PLATFORM_URL=/` these are `/rag/ui/pipelines` and `/builder/`. */
export function productLinks(): ProductLink[] {
  return [
    { id: "rag", label: "Enterprise RAG", href: platformLink("/rag/ui/pipelines") },
    { id: "agentbuilder", label: "AgentBuilder", href: platformLink("/builder/") },
  ];
}

/**
 * The product switcher of the top bar (only when the platform is configured), the same control as in Enterprise RAG:
 * it sits next to the wordmark, shows the current product's name, and opens a list of plain links (Home, then the
 * products; the current one has `aria-current="page"`). Escape and a click outside close it.
 *
 * The kit's top bar has no slot there, so the control is placed right after the brand link, through a portal.
 */
export function ProductSwitcher({ current = "agentbuilder" }: { current?: ProductLink["id"] }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const active = platformActive();
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!active) return undefined;
    const brand = document.querySelector<HTMLElement>(".au-topbar__brand");
    if (!brand) return undefined;
    const host = document.createElement("div");
    host.className = "cx-switch-slot";
    brand.after(host);
    setSlot(host);
    return () => {
      host.remove();
      setSlot(null);
    };
  }, [active]);
  useEffect(() => {
    if (!active) return undefined;
    const close = () => {
      if (ref.current) ref.current.open = false;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && ref.current?.open) {
        close();
        ref.current.querySelector("summary")?.focus();
      }
    };
    const onPointer = (event: MouseEvent) => {
      if (ref.current?.open && event.target instanceof Node && !ref.current.contains(event.target)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
    };
  }, [active]);
  if (!active || !slot) return null;
  const here = productLinks().find((p) => p.id === current);
  return createPortal(
    <details className="au-dropdown cx-switch" ref={ref} data-testid="product-switcher">
      <summary className="cx-switch__btn" aria-label={`Switch product, now in ${here?.label ?? "AgentBuilder"}`}>
        <span>{here?.label ?? "AgentBuilder"}</span>
      </summary>
      <nav className="au-menu" aria-label="Products">
        <div className="au-menu__heading">Atliq AI</div>
        <a className="au-menu__item" href={platformLink("/")}>
          <span className="au-menu__label">Home</span>
        </a>
        {productLinks().map((p) => (
          <a key={p.id} className="au-menu__item" href={p.href} aria-current={p.id === current ? "page" : undefined}>
            <span className="au-menu__label">{p.label}</span>
          </a>
        ))}
      </nav>
    </details>,
    slot,
  );
}
