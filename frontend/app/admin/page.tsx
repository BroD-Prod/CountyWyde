"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAlert } from "../components/AlertProvider";
import Link from "next/link";
import AdminMoveCounty, { type AdminFetch } from "../components/AdminMoveCounty";
import AdminManageAdmins from "../components/AdminManageAdmins";
import AdminTotpSetup from "../components/AdminTotpSetup";

type PendingAccount = {
  id: number;
  username: string;
  county: string;
  state_name: string;
  state_abbreviation: string;
};

type AccountRequest = {
  id: number;
  full_name: string;
  email: string;
  county: string;
  state_name: string;
  state_abbreviation: string;
  notes: string | null;
  created_at: number;
};

type BlockedIp = {
  ip: string;
  reason: string;
  blockedUntil: number;
  createdAt: number;
};

type SuspiciousIp = {
  ip: string;
  score: number;
  resetAt: number;
  updatedAt: number;
};

type RateLimitedIp = {
  ip: string;
  method: string;
  path: string;
  count: number;
  resetAt: number;
  updatedAt: number;
};

type SecurityOverview = {
  blocked: BlockedIp[];
  suspicious: SuspiciousIp[];
  rateLimited: RateLimitedIp[];
};

const API_BASE_RAW =
  process.env.NEXT_PUBLIC_API_URL || process.env.NEXT_PUBLIC_API_BASE;
const API_BASE =
  API_BASE_RAW && API_BASE_RAW !== "undefined" && API_BASE_RAW !== "null"
    ? API_BASE_RAW
    : "http://localhost:1337";

function escapeIfNeeded(value: unknown): string {
  return String(value ?? "");
}

// Why the dashboard is (or isn't) shown. Every admin API call can move the
// page back to one of the blocked states, e.g. when the admin sign-in gets
// too old and the backend asks for a fresh one.
type AccessState =
  | "checking"
  | "signed-out"
  | "not-admin"
  | "reauth"
  | "password-change"
  | "totp-setup"
  | "access-required"
  | "ready";

const ACCESS_CODES: Record<string, AccessState> = {
  admin_login_required: "signed-out",
  not_admin: "not-admin",
  admin_key_disabled: "not-admin",
  admin_reauth_required: "reauth",
  password_change_required: "password-change",
  admin_totp_setup_required: "totp-setup",
  admin_access_required: "access-required",
  admin_access_mismatch: "access-required",
};

type AuditEntry = {
  id: number;
  admin: string;
  via: string;
  action: string;
  target: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
  createdAt: number;
};

const ACTION_LABELS: Record<string, string> = {
  "account.approve": "Approved signup",
  "account.reject": "Rejected signup",
  "account.move_county": "Moved account",
  "account_request.approve": "Accepted account request",
  "account_request.deny": "Denied account request",
  "security.clear_ip": "Cleared IP",
  "security.clear_all": "Cleared all security state",
  "embed_origin.create": "Added embed site",
  "embed_origin.revoke": "Revoked embed site",
  "admin.create_account": "Created admin account",
  "admin.grant": "Granted admin",
  "admin.revoke": "Removed admin",
  "admin.totp_enroll": "Set up authenticator app",
  "admin.totp_reset": "Reset authenticator app",
};

export default function AdminPage() {
  const [access, setAccess] = useState<AccessState>("checking");
  const [adminName, setAdminName] = useState("");
  const [pendingAccounts, setPendingAccounts] = useState<PendingAccount[]>([]);
  const [accountRequests, setAccountRequests] = useState<AccountRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [securityLoading, setSecurityLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [auditLog, setAuditLog] = useState<AuditEntry[]>([]);
  const [securityOverview, setSecurityOverview] = useState<SecurityOverview>({
    blocked: [],
    suspicious: [],
    rateLimited: [],
  });
  const { showAlert } = useAlert();

  const pendingCount = useMemo(() => pendingAccounts.length, [pendingAccounts]);
  const requestCount = useMemo(() => accountRequests.length, [accountRequests]);

  // All admin calls go through here: the session cookie authenticates them
  // (no key in the page), and auth failures switch the page to the right
  // "sign in again" / "not an admin" screen instead of a generic error.
  const adminFetch = useCallback<AdminFetch>(async (path, init = {}) => {
    try {
      const response = await fetch(`${API_BASE}${path}`, {
        ...init,
        credentials: "include",
        cache: "no-store",
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers || {}),
        },
      });
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const blocked = ACCESS_CODES[String(data.code || "")];
      if ((response.status === 401 || response.status === 403) && blocked) {
        setAccess(blocked);
        return null;
      }
      return { ok: response.ok, status: response.status, data };
    } catch {
      return { ok: false, status: 0, data: {} };
    }
  }, []);

  const loadSecurity = useCallback(async () => {
    setSecurityLoading(true);
    try {
      const result = await adminFetch("/admin/security");
      if (!result?.ok) return;
      const data = result.data as Partial<SecurityOverview>;
      setSecurityOverview({
        blocked: Array.isArray(data.blocked) ? data.blocked : [],
        suspicious: Array.isArray(data.suspicious) ? data.suspicious : [],
        rateLimited: Array.isArray(data.rateLimited) ? data.rateLimited : [],
      });
    } finally {
      setSecurityLoading(false);
    }
  }, [adminFetch]);

  const loadAuditLog = useCallback(async () => {
    const result = await adminFetch("/admin/audit-log?limit=50");
    if (result?.ok && Array.isArray(result.data.entries)) {
      setAuditLog(result.data.entries as AuditEntry[]);
    }
  }, [adminFetch]);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    try {
      const [pending, requests] = await Promise.all([
        adminFetch("/admin/pending"),
        adminFetch("/admin/account-requests"),
      ]);
      if (!pending || !requests) return;
      if (!pending.ok) {
        showAlert(String(pending.data.error || "Failed to load pending accounts."), "error");
        return;
      }
      setPendingAccounts(
        Array.isArray(pending.data.pending) ? (pending.data.pending as PendingAccount[]) : [],
      );
      setAccountRequests(
        requests.ok && Array.isArray(requests.data.requests)
          ? (requests.data.requests as AccountRequest[])
          : [],
      );
      await Promise.all([loadSecurity(), loadAuditLog()]);
    } finally {
      setLoading(false);
    }
  }, [adminFetch, loadAuditLog, loadSecurity, showAlert]);

  // Who is signed in? Only real admin accounts get the dashboard.
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/account/session`, { credentials: "include", cache: "no-store" })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (cancelled) return;
        if (!response.ok || !data?.authenticated) {
          setAccess("signed-out");
          return;
        }
        setAdminName(String(data.user?.username || ""));
        if (!data.user?.isAdmin) {
          setAccess("not-admin");
        } else if (data.user?.mustChangePassword) {
          setAccess("password-change");
        } else {
          setAccess("ready");
        }
      })
      .catch(() => {
        if (!cancelled) setAccess("signed-out");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (access !== "ready") return;
    // Deferred so the state updates inside loadDashboard don't run
    // synchronously within the effect.
    const timer = window.setTimeout(() => void loadDashboard(), 0);
    return () => window.clearTimeout(timer);
  }, [access, loadDashboard]);

  const signOut = useCallback(async (nextPath = "/account/login") => {
    await fetch(`${API_BASE}/account/logout`, {
      method: "POST",
      credentials: "include",
    }).catch(() => undefined);
    window.location.href = nextPath;
  }, []);

  const clearSecurity = useCallback(
    async (ip?: string) => {
      setSecurityLoading(true);
      try {
        const result = await adminFetch("/admin/security", {
          method: "DELETE",
          body: JSON.stringify(ip ? { ip } : {}),
        });
        if (!result) return;
        if (!result.ok) {
          showAlert(String(result.data.error || "Failed to clear security state."), "error");
          return;
        }
        showAlert(
          ip ? `Cleared security state for ${ip}.` : "Cleared all security state.",
          "success",
        );
        await Promise.all([loadSecurity(), loadAuditLog()]);
      } finally {
        setSecurityLoading(false);
      }
    },
    [adminFetch, loadAuditLog, loadSecurity, showAlert],
  );

  const accountAction = useCallback(
    async (
      url: string,
      id: number,
      method: "PATCH" | "DELETE",
      successMessage: string,
      errorMessage: string,
    ) => {
      setSelectedId(id);
      try {
        const result = await adminFetch(url, { method, body: JSON.stringify({ id }) });
        if (!result) return;
        if (!result.ok) {
          showAlert(String(result.data.error || errorMessage), "error");
          return;
        }
        setPendingAccounts((prev) => prev.filter((account) => account.id !== id));
        showAlert(successMessage, "success");
        void loadAuditLog();
      } finally {
        setSelectedId(null);
      }
    },
    [adminFetch, loadAuditLog, showAlert],
  );

  const requestAction = useCallback(
    async (
      url: string,
      id: number,
      method: "PATCH" | "DELETE",
      successMessage: string,
      errorMessage: string,
    ) => {
      setSelectedId(id);
      try {
        const result = await adminFetch(url, { method, body: JSON.stringify({ id }) });
        if (!result) return;
        if (!result.ok) {
          showAlert(String(result.data.error || errorMessage), "error");
          return;
        }
        setAccountRequests((prev) => prev.filter((request) => request.id !== id));
        const account = result.data.account as { temporaryPassword?: string } | undefined;
        if (account?.temporaryPassword) {
          showAlert(
            `${successMessage} Temporary password: ${account.temporaryPassword}`,
            "success",
          );
        } else {
          showAlert(successMessage, "success");
        }
        void loadAuditLog();
      } finally {
        setSelectedId(null);
      }
    },
    [adminFetch, loadAuditLog, showAlert],
  );

  if (access === "totp-setup") {
    return (
      <AdminTotpSetup
        adminFetch={adminFetch}
        adminName={adminName}
        onDone={() => {
          showAlert("Authenticator app set up. You'll use it every time you sign in.", "success");
          setAccess("ready");
        }}
        onSignOut={signOut}
      />
    );
  }

  if (access !== "ready") {
    return <AccessGate access={access} adminName={adminName} onSignOut={signOut} />;
  }

  return (
    <main className="min-h-[calc(100vh-5rem)] bg-transparent px-4 py-10 text-slate-100 sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <section className="flex flex-col gap-3 rounded-3xl border border-white/10 bg-white/92 p-6 text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl sm:flex-row sm:items-center sm:justify-between sm:p-8">
          <div>
            <h1 className="text-lg font-semibold text-slate-900">Admin</h1>
            <p className="text-sm text-slate-500">
              Signed in as{" "}
              <span className="font-medium text-slate-700">{escapeIfNeeded(adminName)}</span>.
              Every change here is recorded in the activity log below.
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void loadDashboard()}
              disabled={loading}
              className="rounded-2xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white shadow-lg shadow-sky-950/20 transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading ? "Loading..." : "Refresh"}
            </button>
            <button
              type="button"
              onClick={() => void signOut("/")}
              className="rounded-2xl border border-slate-200 px-5 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
            >
              Sign out
            </button>
          </div>
        </section>

        <section className="overflow-hidden rounded-4xl border border-white/10 bg-white/92 text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl">
          <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 sm:px-8">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                Pending Signups
              </h2>
              <p className="text-sm text-slate-500">
                {pendingCount} account(s) waiting for review
              </p>
            </div>
          </div>

          {pendingAccounts.length === 0 ? (
            <div className="px-6 py-14 text-center text-sm text-slate-500 sm:px-8">
              No pending signups.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {pendingAccounts.map((account) => (
                <div
                  key={account.id}
                  className="flex flex-col gap-4 px-6 py-5 transition hover:bg-slate-50 sm:flex-row sm:items-center sm:justify-between sm:px-8"
                >
                  <div className="min-w-0">
                    <p className="truncate text-base font-semibold text-slate-900">
                      {escapeIfNeeded(account.username)}
                    </p>
                    <p className="mt-1 text-sm text-slate-500">
                      {escapeIfNeeded(account.county)},{" "}
                      {escapeIfNeeded(account.state_abbreviation)} —{" "}
                      {escapeIfNeeded(account.state_name)}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={selectedId === account.id}
                      onClick={() =>
                        void accountAction(
                          "/admin/approve",
                          account.id,
                          "PATCH",
                          "Account approved.",
                          "Failed to approve account.",
                        )
                      }
                      className="rounded-2xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-sky-950/20 transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={selectedId === account.id}
                      onClick={() =>
                        void accountAction(
                          "/admin/reject",
                          account.id,
                          "DELETE",
                          "Account rejected and removed.",
                          "Failed to reject account.",
                        )
                      }
                      className="rounded-2xl border border-red-300 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="overflow-hidden rounded-4xl border border-white/10 bg-white/92 text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl">
          <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 sm:px-8">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                Account Requests
              </h2>
              <p className="text-sm text-slate-500">
                {requestCount} request(s) submitted from Contact Us
              </p>
            </div>
          </div>

          {accountRequests.length === 0 ? (
            <div className="px-6 py-14 text-center text-sm text-slate-500 sm:px-8">
              No pending account requests.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {accountRequests.map((request) => (
                <div
                  key={request.id}
                  className="flex flex-col gap-4 px-6 py-5 transition hover:bg-slate-50 sm:flex-row sm:items-center sm:justify-between sm:px-8"
                >
                  <div className="min-w-0">
                    <p className="truncate text-base font-semibold text-slate-900">
                      {escapeIfNeeded(request.full_name)}
                    </p>
                    <p className="mt-1 text-sm text-slate-500">
                      {escapeIfNeeded(request.email)}
                    </p>
                    <p className="mt-1 text-sm text-slate-500">
                      {escapeIfNeeded(request.county)}, {" "}
                      {escapeIfNeeded(request.state_abbreviation)} - {" "}
                      {escapeIfNeeded(request.state_name)}
                    </p>
                    {request.notes ? (
                      <p className="mt-1 text-sm text-slate-500">
                        Notes: {escapeIfNeeded(request.notes)}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={selectedId === request.id}
                      onClick={() =>
                        void requestAction(
                          "/admin/account-requests/approve",
                          request.id,
                          "PATCH",
                          "Request approved and account created.",
                          "Failed to approve request.",
                        )
                      }
                      className="rounded-2xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-sky-950/20 transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      disabled={selectedId === request.id}
                      onClick={() =>
                        void requestAction(
                          "/admin/account-requests/reject",
                          request.id,
                          "DELETE",
                          "Request denied.",
                          "Failed to deny request.",
                        )
                      }
                      className="rounded-2xl border border-red-300 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-700 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Deny
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <AdminMoveCounty
          apiBase={API_BASE}
          adminFetch={adminFetch}
          onChange={() => void loadAuditLog()}
        />

        <AdminManageAdmins adminFetch={adminFetch} onChange={() => void loadAuditLog()} />

        <section className="rounded-4xl border border-white/10 bg-white/92 p-6 text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl sm:p-8">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                Security State
              </h2>
              <p className="text-sm text-slate-500">
                View and clear persisted blocks, suspicion scores, and
                rate-limit buckets.
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void loadSecurity()}
                disabled={securityLoading}
                className="rounded-2xl border border-sky-300 bg-sky-50 px-4 py-2 text-sm font-semibold text-sky-700 transition hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {securityLoading ? "Refreshing..." : "Refresh"}
              </button>
              <button
                type="button"
                onClick={() => void clearSecurity()}
                disabled={securityLoading}
                className="rounded-2xl border border-red-300 bg-red-50 px-4 py-2 text-sm font-semibold text-red-700 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60"
              >
                Clear All
              </button>
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <h3 className="text-sm font-semibold text-slate-900">
                Blocked IPs
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                {securityOverview.blocked.length} active
              </p>
              <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-xs">
                {securityOverview.blocked.map((item) => (
                  <li
                    key={`blocked-${item.ip}`}
                    className="rounded-xl border border-slate-100 bg-slate-50 p-2"
                  >
                    <p className="font-semibold text-slate-900">{item.ip}</p>
                    <p className="text-slate-500">{item.reason}</p>
                    <button
                      type="button"
                      onClick={() => void clearSecurity(item.ip)}
                      className="mt-1 text-xs font-semibold text-red-600 underline-offset-2 hover:underline"
                    >
                      Clear IP
                    </button>
                  </li>
                ))}
              </ul>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <h3 className="text-sm font-semibold text-slate-900">
                Suspicious IPs
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                {securityOverview.suspicious.length} tracked
              </p>
              <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-xs">
                {securityOverview.suspicious.map((item) => (
                  <li
                    key={`suspicious-${item.ip}`}
                    className="rounded-xl border border-slate-100 bg-slate-50 p-2"
                  >
                    <p className="font-semibold text-slate-900">{item.ip}</p>
                    <p className="text-slate-500">Score: {item.score}</p>
                    <button
                      type="button"
                      onClick={() => void clearSecurity(item.ip)}
                      className="mt-1 text-xs font-semibold text-red-600 underline-offset-2 hover:underline"
                    >
                      Clear IP
                    </button>
                  </li>
                ))}
              </ul>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <h3 className="text-sm font-semibold text-slate-900">
                Rate-Limit Buckets
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                {securityOverview.rateLimited.length} active
              </p>
              <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-xs">
                {securityOverview.rateLimited.map((item) => (
                  <li
                    key={`rate-${item.ip}-${item.method}-${item.path}`}
                    className="rounded-xl border border-slate-100 bg-slate-50 p-2"
                  >
                    <p className="font-semibold text-slate-900">{item.ip}</p>
                    <p className="text-slate-500">
                      {item.method} {item.path}
                    </p>
                    <p className="text-slate-500">Count: {item.count}</p>
                    <button
                      type="button"
                      onClick={() => void clearSecurity(item.ip)}
                      className="mt-1 text-xs font-semibold text-red-600 underline-offset-2 hover:underline"
                    >
                      Clear IP
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        <section className="overflow-hidden rounded-4xl border border-white/10 bg-white/92 text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl">
          <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 sm:px-8">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Activity Log</h2>
              <p className="text-sm text-slate-500">
                The last {auditLog.length} admin actions, newest first.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadAuditLog()}
              className="rounded-2xl border border-sky-300 bg-sky-50 px-4 py-2 text-sm font-semibold text-sky-700 transition hover:bg-sky-100"
            >
              Refresh
            </button>
          </div>
          {auditLog.length === 0 ? (
            <div className="px-6 py-10 text-center text-sm text-slate-500 sm:px-8">
              No admin actions recorded yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-xl text-left text-sm">
                <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-6 py-2 font-semibold sm:px-8">When</th>
                    <th className="px-3 py-2 font-semibold">Admin</th>
                    <th className="px-3 py-2 font-semibold">Action</th>
                    <th className="px-3 py-2 font-semibold">Target</th>
                    <th className="px-6 py-2 font-semibold sm:px-8">IP</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {auditLog.map((entry) => (
                    <tr key={entry.id}>
                      <td className="whitespace-nowrap px-6 py-2 text-slate-500 sm:px-8">
                        {new Date(entry.createdAt).toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-slate-700">
                        {escapeIfNeeded(entry.admin)}
                        {entry.via !== "session" && (
                          <span className="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">
                            {escapeIfNeeded(entry.via)}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 font-medium text-slate-900">
                        {ACTION_LABELS[entry.action] || escapeIfNeeded(entry.action)}
                      </td>
                      <td className="px-3 py-2 text-slate-700">
                        {escapeIfNeeded(entry.target ?? "")}
                        {entry.action === "account.move_county" && entry.details
                          ? ` → ${escapeIfNeeded(entry.details.county)}, ${escapeIfNeeded(entry.details.state)}`
                          : ""}
                      </td>
                      <td className="px-6 py-2 text-slate-500 sm:px-8">
                        {escapeIfNeeded(entry.ip ?? "")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

const GATE_COPY: Record<
  Exclude<AccessState, "ready" | "totp-setup">,
  { title: string; body: string }
> = {
  checking: { title: "Checking access…", body: "" },
  "signed-out": {
    title: "Admin sign-in required",
    body: "Sign in with your administrator account (password and authenticator app), then come back to this page.",
  },
  "not-admin": {
    title: "Not authorized",
    body: "This account doesn't have administrator access. If you need it, ask an existing CountyWyde administrator.",
  },
  reauth: {
    title: "Please sign in again",
    body: "For security, admin tools require a recent sign-in. Sign in again to continue.",
  },
  "password-change": {
    title: "Change your password first",
    body: "Your account is using a temporary password. Set a new one before using admin tools.",
  },
  "access-required": {
    title: "Use the protected admin address",
    body: "Admin tools only work through CountyWyde's Cloudflare-protected admin address, signed in with your own work account. Open the admin page from there.",
  },
};

function AccessGate({
  access,
  adminName,
  onSignOut,
}: {
  access: Exclude<AccessState, "ready" | "totp-setup">;
  adminName: string;
  onSignOut: (nextPath?: string) => Promise<void>;
}) {
  const copy = GATE_COPY[access];
  return (
    <main className="min-h-[calc(100vh-5rem)] bg-transparent px-4 py-16 text-slate-100 sm:px-6">
      <section className="mx-auto max-w-md rounded-3xl border border-white/10 bg-white/92 p-8 text-center text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl">
        <h1 className="text-xl font-semibold">{copy.title}</h1>
        {copy.body && <p className="mt-3 text-sm text-slate-600">{copy.body}</p>}
        {adminName && access !== "checking" && access !== "signed-out" && (
          <p className="mt-2 text-xs text-slate-500">Signed in as {adminName}</p>
        )}
        <div className="mt-6 flex justify-center gap-2">
          {access === "signed-out" && (
            <Link
              href="/account/login"
              className="rounded-2xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-sky-500"
            >
              Sign in
            </Link>
          )}
          {access === "reauth" && (
            <button
              type="button"
              onClick={() => void onSignOut("/account/login")}
              className="rounded-2xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-sky-500"
            >
              Sign in again
            </button>
          )}
          {access === "password-change" && (
            <Link
              href="/account/change-password"
              className="rounded-2xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-sky-500"
            >
              Change password
            </Link>
          )}
          {access === "not-admin" && (
            <Link
              href="/"
              className="rounded-2xl border border-slate-200 px-5 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
            >
              Back to search
            </Link>
          )}
        </div>
      </section>
    </main>
  );
}
