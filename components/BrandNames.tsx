"use client";
// Settings: rename brands. Only shown to roles that may update a brand (Owner, Org Admin).
import { useEffect, useState } from "react";
import { apiGet, apiPatch, ApiError } from "@/lib/client/api";
import { useAuth } from "@/components/auth/AuthProvider";

interface Brand { id: string; name: string }

export function BrandNames() {
  const { can } = useAuth();
  const allowed = can("brand:update");
  const [brands, setBrands] = useState<Brand[]>([]);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (allowed) apiGet<{ brands: Brand[] }>("/api/brands").then((r) => setBrands(r.brands)).catch(() => setNote({ ok: false, text: "Could not load brands" }));
  }, [allowed]);
  if (!allowed) return null;

  async function save(e: React.FormEvent, brand: Brand) {
    e.preventDefault(); setNote(null); setBusy(brand.id);
    try {
      const saved = await apiPatch<Brand>(`/api/brands/${brand.id}`, { name: draft[brand.id] });
      setBrands((list) => list.map((b) => (b.id === brand.id ? { ...b, name: saved.name } : b)));
      setDraft(({ [brand.id]: _saved, ...rest }) => rest);
      setNote({ ok: true, text: `Brand renamed to "${saved.name}".` });
    } catch (err) { setNote({ ok: false, text: err instanceof ApiError ? err.message : "Could not rename the brand" }); }
    finally { setBusy(null); }
  }

  return (
    <section className="mb-5 rounded-card border p-5" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
      <h2 className="text-[15px] font-semibold">Brand name</h2>
      <p className="mb-4 mt-1 text-[13px]" style={{ color: "var(--muted)" }}>Shown in the brand list on every page. Renaming keeps all data and connections.</p>
      {note && <p role="status" className="mb-3 text-[13px]" style={{ color: note.ok ? "var(--ink)" : "var(--crit)" }}>{note.text}</p>}
      <div className="flex flex-col gap-2">{brands.map((b) => {
        const value = draft[b.id] ?? b.name;
        return (
          <form key={b.id} onSubmit={(e) => save(e, b)} className="flex gap-2">
            <input aria-label={`Name of brand ${b.name}`} value={value} minLength={2} maxLength={120} required onChange={(e) => setDraft((d) => ({ ...d, [b.id]: e.target.value }))}
              className="min-w-0 flex-1 rounded-[9px] border px-3 py-2 text-[13px]" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--ink)" }} />
            <button disabled={busy === b.id || value.trim().length < 2 || value.trim() === b.name} className="rounded-lg px-4 py-2 text-[13px] font-semibold disabled:opacity-50" style={{ background: "var(--accent)", color: "var(--plane)" }}>Save</button>
          </form>);
      })}</div>
    </section>
  );
}
