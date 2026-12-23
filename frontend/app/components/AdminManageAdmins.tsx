"use client";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { useAlert } from "./AlertProvider";
import type { AdminFetch } from "./AdminMoveCounty";

// Admin-page section for choosing who else is an admin. Adding someone who
// has no account creates an admin-only account (no county) with a one-time
// password, shown here once for the admin to pass on. Every change asks for
// the acting admin's password again; admins can't remove themselves.

type AdminRow = {
  id: number;
  username: string;
  county: string | null;
  stateAbbreviation: string | null;
  pendingFirstSignIn: boolean;
  authenticatorSetUp: boolean;
  isYou: boolean;
};

const inputClass =
  "block w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm text-black shadow-sm outline-none transition placeholder-slate-400 focus:border-slate-700 focus:ring-2 focus:ring-slate-200";
const primaryButton =
  "rounded-2xl bg-sky-600 px-5 py-3 text-sm font-semibold text-white shadow-lg shadow-sky-950/20 transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60";
const secondaryButton =
  "rounded-xl border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50";

function Badge({ children, tone = "slate" }: { children: React.ReactNode; tone?: "slate" | "amber" }) {
  const colors = tone === "amber" ? "bg-amber-100 text-amber-700" : "bg-slate-100 text-slate-600";
  return <span className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${colors}`}>{children}</span>;
}

export default function AdminManageAdmins({
  adminFetch,
  onChange,
}: {
  adminFetch: AdminFetch;
  onChange?: () => void;
}) {
  const { showAlert } = useAlert();
  const [admins, setAdmins] = useState<AdminRow[] | null>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [needsCreate, setNeedsCreate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null);

  const [removingId, setRemovingId] = useState<number | null>(null);
  const [removePassword, setRemovePassword] = useState("");

  const showAdmins = useCallback(
    (result: Awaited<ReturnType<AdminFetch>>) => {
      if (!result) return;
      if (!result.ok) {
        showAlert(String(result.data.error || "Could not load admins."), "error");
        return;
      }
      setAdmins(Array.isArray(result.data.admins) ? (result.data.admins as AdminRow[]) : []);
    },
    [showAlert],
  );
  const load = useCallback(
    async () => showAdmins(await adminFetch("/admin/admins")),
    [adminFetch, showAdmins],
  );

  useEffect(() => {
    adminFetch("/admin/admins").then(showAdmins);
  }, [adminFetch, showAdmins]);

  async function add(e: FormEvent<HTMLFormElement>, create = false) {
    e.preventDefault();
    setSaving(true);
    try {
      const result = await adminFetch("/admin/admins", {
        method: "POST",
        body: JSON.stringify({ username: email.trim(), password, create }),
      });
      if (!result) return;
      const data = result.data as { error?: string; code?: string; message?: string; temporaryPassword?: string };
      if (data.code === "account_not_found") {
        setNeedsCreate(true);
        return;
      }
      if (!result.ok) {
        showAlert(data.error || "Could not add admin.", "error");
        return;
      }
      if (data.temporaryPassword) {
        setCreated({ username: email.trim().toLowerCase(), password: data.temporaryPassword });
      } else {
        showAlert(data.message || "Admin added.", "success");
      }
      setEmail("");
      setPassword("");
      setNeedsCreate(false);
      await load();
      onChange?.();
    } finally {
      setSaving(false);
    }
  }

  async function remove(admin: AdminRow) {
    setSaving(true);
    try {
      const result = await adminFetch("/admin/admins", {
        method: "DELETE",
        body: JSON.stringify({ id: admin.id, password: removePassword }),
      });
      if (!result) return;
      if (!result.ok) {
        showAlert(String(result.data.error || "Could not remove admin."), "error");
        return;
      }
      showAlert(String(result.data.message || "Admin removed."), "success");
      setRemovingId(null);
      setRemovePassword("");
      await load();
      onChange?.();
    } finally {
      setSaving(false);
    }
  }

  async function copyPassword() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.password);
      showAlert("Password copied.", "success");
    } catch {
      showAlert("Couldn't copy. Select the password and copy it instead.", "error");
    }
  }

  return (
    <section className="overflow-hidden rounded-4xl border border-white/10 bg-white/92 text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl">
      <div className="border-b border-slate-200 px-6 py-4 sm:px-8">
        <h2 className="text-lg font-semibold text-slate-900">Admins</h2>
        <p className="text-sm text-slate-500">
          Admins can approve accounts and change anything on this page. Every change is emailed to all
          admins.
        </p>
      </div>

      {admins && admins.length > 0 && (
        <div className="divide-y divide-slate-100">
          {admins.map((admin) => (
            <div key={admin.id} className="px-6 py-4 sm:px-8">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-900">
                    {admin.username}
                    {admin.isYou && <Badge>you</Badge>}
                    {admin.pendingFirstSignIn && <Badge tone="amber">hasn&rsquo;t signed in yet</Badge>}
                    {!admin.pendingFirstSignIn && !admin.authenticatorSetUp && (
                      <Badge tone="amber">no authenticator app yet</Badge>
                    )}
                  </p>
                  <p className="text-sm text-slate-500">
                    {admin.county
                      ? `${admin.county}${admin.stateAbbreviation ? `, ${admin.stateAbbreviation}` : ""}`
                      : "Admin only (no county)"}
                  </p>
                </div>
                {!admin.isYou && removingId !== admin.id && (
                  <button
                    type="button"
                    onClick={() => {
                      setRemovingId(admin.id);
                      setRemovePassword("");
                    }}
                    className="rounded-xl border border-red-300 bg-red-50 px-4 py-2 text-sm font-semibold text-red-700 transition hover:bg-red-100"
                  >
                    Remove admin
                  </button>
                )}
              </div>

              {removingId === admin.id && (
                <form
                  className="mt-3 space-y-3 rounded-2xl bg-slate-50 p-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void remove(admin);
                  }}
                >
                  <p className="text-sm text-slate-700">
                    Remove admin rights from {admin.username}? They&rsquo;ll be signed out everywhere.
                    {admin.county ? " Their county account stays." : ""}
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="password"
                      value={removePassword}
                      onChange={(e) => setRemovePassword(e.target.value)}
                      placeholder="Your password"
                      autoComplete="current-password"
                      className={inputClass}
                      aria-label="Your password"
                    />
                    <button
                      type="submit"
                      disabled={saving || !removePassword}
                      className="rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-red-500 disabled:opacity-60"
                    >
                      {saving ? "Removing..." : "Remove"}
                    </button>
                    <button type="button" onClick={() => setRemovingId(null)} className={secondaryButton}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </div>
          ))}
        </div>
      )}

      {created && (
        <div className="mx-6 my-5 space-y-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 sm:mx-8">
          <p className="text-sm font-semibold text-emerald-900">Account created for {created.username}</p>
          <p className="text-sm text-emerald-900">
            Send them this one-time password through a different channel from their email (a text or a call,
            for example). It won&rsquo;t be shown again. They&rsquo;ll choose their own password at their
            first sign-in, then set up an authenticator app.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <code className="block flex-1 select-all rounded-xl bg-white px-4 py-3 font-mono text-sm text-slate-900">
              {created.password}
            </code>
            <button type="button" onClick={() => void copyPassword()} className={secondaryButton}>
              Copy
            </button>
            <button type="button" onClick={() => setCreated(null)} className={secondaryButton}>
              Done
            </button>
          </div>
        </div>
      )}

      <form
        className="space-y-3 border-t border-slate-100 px-6 py-5 sm:px-8"
        onSubmit={(e) => void add(e, needsCreate)}
      >
        <h3 className="text-sm font-semibold text-slate-900">Add an admin</h3>
        <div className="flex flex-col gap-3 sm:flex-row">
          <input
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setNeedsCreate(false);
            }}
            placeholder="Their email"
            autoComplete="off"
            className={inputClass}
            aria-label="New admin's email"
          />
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Your password"
            autoComplete="current-password"
            className={inputClass}
            aria-label="Your password"
          />
        </div>
        {needsCreate && (
          <p className="rounded-2xl bg-amber-50 p-3 text-sm text-amber-800">
            There&rsquo;s no account for {email.trim()}. Create an admin-only account (no county) for
            them? You&rsquo;ll get a one-time password to give them.
          </p>
        )}
        <div className="flex gap-2">
          <button type="submit" disabled={saving || !email.trim() || !password} className={primaryButton}>
            {saving ? "Saving..." : needsCreate ? "Create admin account" : "Add admin"}
          </button>
          {needsCreate && (
            <button type="button" onClick={() => setNeedsCreate(false)} className={secondaryButton}>
              Cancel
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
