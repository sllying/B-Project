import type { QueryClient } from "@tanstack/react-query";

const switchGuards = new WeakMap<QueryClient, {
  confirm: (companyId: string) => boolean;
  sync: (companyId: string | null) => void;
}>();

export function confirmKnowledgeCompanySwitch(app: QueryClient, companyId: string) {
  return switchGuards.get(app)?.confirm(companyId) ?? true;
}

// BrowserRouter has committed a location or the company selection changed.
// A cancelled pop temporarily changes window.location before history.go returns.
export function syncKnowledgeLocation(app: QueryClient, companyId: string | null) {
  switchGuards.get(app)?.sync(companyId);
}

// Only the mounted detail asks about leaving within this company. One set of
// listeners handles both warnings, regardless of which mounted first.
const details = new WeakMap<Window, () => boolean>();

export function guardKnowledgeExit(hasRequest: () => boolean) {
  details.set(window, hasRequest);
  return () => {
    if (details.get(window) === hasRequest) details.delete(window);
  };
}

// Pending requests outlive the detail, including during a session recheck.
export function guardKnowledgeReload(
  app: QueryClient, hasRequest: (nextCompanyId?: string) => boolean, abandon: (nextCompanyId: string) => void,
  routeCompany: (pathname: string) => string | null,
) {
  let here = new URL(window.location.href);
  let entry = window.history.state;
  function warn(event: BeforeUnloadEvent) {
    if (!hasRequest()) return;
    event.preventDefault();
    event.returnValue = true;
  }
  function confirmSwitch() {
    return window.confirm("采购核对结果尚未确认，原操作仍可能生效。切换公司会清除当前标签页的待查回执信息，无法再用原请求核对。确认放弃查询并切换公司？");
  }
  switchGuards.set(app, {
    confirm(next) {
      if (!hasRequest(next)) return true;
      if (!confirmSwitch()) return false;
      abandon(next);
      return true;
    },
    sync(selected) {
      here = new URL(window.location.href);
      entry = window.history.state;
      const next = routeCompany(here.pathname);
      if (selected && hasRequest(selected)) abandon(selected);
      else if (next && hasRequest(next)) abandon(next);
    },
  });
  function leave(next: URL) {
    if (next.origin !== here.origin || next.pathname === here.pathname || !hasRequest()) return true;
    const company = routeCompany(next.pathname);
    if (company && hasRequest(company)) return confirmSwitch();
    return !details.get(window)?.()
      || window.confirm("采购核对结果尚未确认。离开后操作仍可能生效，请返回原单查回执。刷新、关闭、切换公司或账号会清除查询信息。确认离开？");
  }
  function click(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const link = event.target instanceof Element && event.target.closest("a[href]");
    if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
    if (leave(new URL(link.href, here))) return;
    event.preventDefault();
    event.stopPropagation();
  }
  function traverse(event: PopStateEvent) {
    if (leave(new URL(window.location.href))) return;
    event.stopImmediatePropagation();
    const delta = entry?.idx - event.state?.idx;
    if (Number.isInteger(delta) && delta !== 0) {
      window.history.go(delta);
    } else {
      window.history.pushState(entry, "", here);
    }
  }
  window.addEventListener("beforeunload", warn);
  window.addEventListener("click", click, true);
  window.addEventListener("popstate", traverse, true);
  return () => {
    switchGuards.delete(app);
    window.removeEventListener("beforeunload", warn);
    window.removeEventListener("click", click, true);
    window.removeEventListener("popstate", traverse, true);
  };
}
