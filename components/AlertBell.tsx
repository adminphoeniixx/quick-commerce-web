"use client";
// Header bell: open (not acknowledged) alerts, red when any is critical. Refreshes every minute.
import Link from "next/link";
import { useEffect, useState } from "react";
import { Bell } from "lucide-react";
import { apiGet } from "@/lib/client/api";

export function AlertBell() {
  const [n, setN] = useState<{ open: number; critical: number } | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => apiGet<{ open: number; critical: number }>("/api/alerts/unread").then((d) => live && setN(d)).catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, []);
  const count = n?.open ?? 0;
  return (
    <Link href="/dashboard/alerts" aria-label={count ? `${count} open alerts` : "Alerts"} className="relative grid h-9 w-9 place-items-center rounded-[10px] border"
      style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--ink-2)" }}>
      <Bell size={17} />
      {count > 0 && (
        <span className="absolute -right-1.5 -top-1.5 min-w-[18px] rounded-full px-1 text-center text-[10px] font-bold leading-[18px]"
          style={{ background: n!.critical ? "var(--crit)" : "var(--warn)", color: "#fff" }}>{count > 99 ? "99+" : count}</span>
      )}
    </Link>
  );
}
