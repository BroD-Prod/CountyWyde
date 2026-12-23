"use client";
import { FormEvent, useEffect, useState } from "react";
import QRCode from "qrcode";
import type { AdminFetch } from "./AdminMoveCounty";

// Shown on the admin page to an admin who hasn't set up an authenticator app
// yet: admin tools require one. Step 1 re-checks the password and gets a new
// secret; step 2 confirms a code from the app, after which sign-ins use the
// app instead of an emailed code. The QR code is drawn in the browser, so the
// secret never goes to a third-party service.

const inputClass =
  "block w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm text-black shadow-sm outline-none transition placeholder-slate-400 focus:border-slate-700 focus:ring-2 focus:ring-slate-200";
const buttonClass =
  "w-full rounded-2xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60";

export default function AdminTotpSetup({
  adminFetch,
  adminName,
  onDone,
  onSignOut,
}: {
  adminFetch: AdminFetch;
  adminName: string;
  onDone: () => void;
  onSignOut: (nextPath?: string) => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  const [secret, setSecret] = useState("");
  const [otpauthUrl, setOtpauthUrl] = useState("");
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!otpauthUrl) return;
    let cancelled = false;
    QRCode.toDataURL(otpauthUrl, { margin: 1, width: 220, errorCorrectionLevel: "M" })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl("");
      });
    return () => {
      cancelled = true;
    };
  }, [otpauthUrl]);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const result = await adminFetch("/admin/totp/setup", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      if (!result) return;
      if (!result.ok) {
        setError(String(result.data.error || "Couldn't start setup."));
        return;
      }
      setPassword("");
      setSecret(String(result.data.secret || ""));
      setOtpauthUrl(String(result.data.otpauthUrl || ""));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const result = await adminFetch("/admin/totp/confirm", {
        method: "POST",
        body: JSON.stringify({ code }),
      });
      if (!result) return;
      if (!result.ok) {
        setError(String(result.data.error || "That code didn't work."));
        if (result.data.code === "totp_setup_restart") {
          // Too many wrong codes: the server discarded this secret.
          setSecret("");
          setOtpauthUrl("");
          setQrDataUrl("");
          setCode("");
        }
        return;
      }
      setSecret("");
      setOtpauthUrl("");
      onDone();
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-[calc(100vh-5rem)] bg-transparent px-4 py-16 text-slate-100 sm:px-6">
      <section className="mx-auto max-w-md rounded-3xl border border-white/10 bg-white/92 p-8 text-slate-900 shadow-2xl shadow-black/30 backdrop-blur-xl">
        <h1 className="text-center text-xl font-semibold">Set up your authenticator app</h1>
        <p className="mt-3 text-center text-sm text-slate-600">
          Admin tools need a code from an authenticator app (Google Authenticator,
          Microsoft Authenticator, 1Password and others) instead of an emailed code.
        </p>
        {adminName && <p className="mt-2 text-center text-xs text-slate-500">Signed in as {adminName}</p>}

        {!otpauthUrl ? (
          <form className="mt-6 space-y-3" onSubmit={start}>
            <label className="block text-sm font-medium text-slate-700" htmlFor="totp-password">
              Confirm your password to begin
            </label>
            <input
              id="totp-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className={inputClass}
            />
            <button type="submit" disabled={busy || !password} className={buttonClass}>
              {busy ? "Checking..." : "Continue"}
            </button>
          </form>
        ) : (
          <form className="mt-6 space-y-4" onSubmit={confirm}>
            <p className="text-sm text-slate-700">
              1. Scan this code with your authenticator app.
            </p>
            <div className="flex justify-center">
              {qrDataUrl ? (
                // A data: URL generated in the browser; next/image adds nothing here.
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qrDataUrl} alt="QR code for your authenticator app" width={220} height={220} />
              ) : (
                <div className="h-[220px] w-[220px] animate-pulse rounded-xl bg-slate-100" />
              )}
            </div>
            <details className="text-xs text-slate-600">
              <summary className="cursor-pointer">Can&apos;t scan? Enter this key instead</summary>
              <p className="mt-2 break-all rounded-xl bg-slate-100 p-3 font-mono text-sm text-slate-800">
                {secret.replace(/(.{4})/g, "$1 ").trim()}
              </p>
            </details>
            <label className="block text-sm text-slate-700" htmlFor="totp-code">
              2. Enter the 6-digit code the app shows.
            </label>
            <input
              id="totp-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
              className={`${inputClass} text-center font-mono text-xl tracking-[0.3em]`}
            />
            <button type="submit" disabled={busy || code.length !== 6} className={buttonClass}>
              {busy ? "Checking..." : "Turn on authenticator app"}
            </button>
          </form>
        )}

        {error && <p className="mt-4 text-center text-sm font-medium text-red-600">{error}</p>}

        <div className="mt-6 text-center">
          <button
            type="button"
            onClick={() => void onSignOut("/")}
            className="text-sm font-semibold text-slate-500 transition hover:text-slate-700"
          >
            Sign out
          </button>
        </div>
      </section>
    </main>
  );
}
