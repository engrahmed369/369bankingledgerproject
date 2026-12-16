"use client";

import React, { useEffect, useState } from "react";
import {
  AccountLookupResponse,
  AccountSummary,
  changeAccountPassword,
  closeBankAccount,
  confirmPasswordReset,
  depositMoney,
  fetchMyAccount,
  loginUser,
  lookupAccountByNumber,
  requestPasswordReset,
  signupUser,
  transferMoney,
  verifyUserOtp,
} from "@/lib/api";

type AuthMode = "login" | "signup" | "verify" | "forgot";

function formatSsnDisplay(digits: string): string {
  const clean = digits.replace(/\D/g, "").slice(0, 9);
  if (!clean) return digits;
  if (clean.length <= 3) return clean;
  if (clean.length <= 5) return `${clean.slice(0, 3)}-${clean.slice(3)}`;
  return `${clean.slice(0, 3)}-${clean.slice(3, 5)}-${clean.slice(5)}`;
}

function formatUsd(value: string | number): string {
  return Number(value).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function createIdempotencyKey(p: string) {
  return typeof crypto !== "undefined" && crypto.randomUUID ? `${p}-${crypto.randomUUID()}` : `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function BankingDashboardPage() {
  const [token, setToken] = useState<string>("");
  const [authMode, setAuthMode] = useState<AuthMode>("login");

  const [fullName, setFullName] = useState<string>("");
  const [signupSsn, setSignupSsn] = useState<string>("");
  const [email, setEmail] = useState<string>("");
  const [password, setPassword] = useState<string>("");
  const [otpCode, setOtpCode] = useState<string>("");
  const [devOtpHint, setDevOtpHint] = useState<string>("");

  const [resetSsn, setResetSsn] = useState<string>("");
  const [resetOtpSent, setResetOtpSent] = useState<boolean>(false);
  const [newResetPassword, setNewResetPassword] = useState<string>("");

  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [depositAmount, setDepositAmount] = useState<string>("");
  const [depositNote, setDepositNote] = useState<string>("");

  const [receiverIban, setReceiverIban] = useState<string>("");
  const [verifiedRecipient, setVerifiedRecipient] =
    useState<AccountLookupResponse | null>(null);
  const [lookupError, setLookupError] = useState<string>("");
  const [lookingUp, setLookingUp] = useState<boolean>(false);

  const [transferAmount, setTransferAmount] = useState<string>("");
  const [transferNote, setTransferNote] = useState<string>("");
  const [showPaymentConfirm, setShowPaymentConfirm] = useState<boolean>(false);
  const [transferIdemKey, setTransferIdemKey] = useState<string>("");
  const [depositIdemKey, setDepositIdemKey] = useState<string>("");

  const [currentPwd, setCurrentPwd] = useState<string>("");
  const [newPwd, setNewPwd] = useState<string>("");
  const [closePwd, setClosePwd] = useState<string>("");
  const [closeReason, setCloseReason] = useState<string>("");

  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [successMsg, setSuccessMsg] = useState<string>("");
  const [copiedField, setCopiedField] = useState<string>("");
  const [cooldownSecs, setCooldownSecs] = useState<number>(0);

  async function loadAccountData(activeToken: string) {
    try {
      setLoading(true);
      const summary = await fetchMyAccount(activeToken);
      setAccount(summary);
    } catch (err: unknown) {
      localStorage.removeItem("banking_jwt");
      setToken("");
      setAccount(null);
      setErrorMsg(err instanceof Error ? err.message : "Session expired");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const savedToken = localStorage.getItem("banking_jwt");
    if (savedToken) {
      setToken(savedToken);
      loadAccountData(savedToken);
    }
  }, []);

  useEffect(() => {
    const clean = receiverIban.trim().toUpperCase();
    setVerifiedRecipient(null);
    setLookupError("");
    setShowPaymentConfirm(false);

    if (!token || clean.length < 15) return;

    const timer = setTimeout(async () => {
      try {
        setLookingUp(true);
        const res = await lookupAccountByNumber(token, clean);
        if (res.is_self) {
          setLookupError("This is your own Account # — self-transfer is not allowed.");
        } else {
          setVerifiedRecipient(res);
        }
      } catch (err: unknown) {
        setLookupError(
          err instanceof Error ? err.message : "Account # (IBAN) not found"
        );
      } finally {
        setLookingUp(false);
      }
    }, 350);

    return () => clearTimeout(timer);
  }, [receiverIban, token]);

  useEffect(() => {
    if (cooldownSecs <= 0) return;
    const t = setInterval(() => {
      setCooldownSecs((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [cooldownSecs]);

  function handleAuthError(err: unknown, fallback: string) {
    const msg = err instanceof Error ? err.message : fallback;
    setErrorMsg(msg);
    const secMatch = msg.match(/\((\d+)s\)/) || msg.match(/(\d+)\s*seconds/i);
    if (secMatch) {
      setCooldownSecs(Number(secMatch[1]));
    }
  }

  async function handleSignup(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    const digits = signupSsn.replace(/\D/g, "");
    if (digits.length !== 9) {
      setErrorMsg("Please enter a valid 9-digit US SSN / TIN (XXX-XX-XXXX).");
      return;
    }
    setLoading(true);
    try {
      const res = await signupUser(email, password, fullName, digits);
      setDevOtpHint(res.dev_otp_code);
      setOtpCode(res.dev_otp_code);
      setSuccessMsg(`${res.message} (Code: ${res.dev_otp_code})`);
      setAuthMode("verify");
    } catch (err: unknown) {
      handleAuthError(err, "Signup failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyOtp(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    setLoading(true);
    try {
      const res = await verifyUserOtp(email, otpCode);
      setSuccessMsg(`Account verified! US Account #: ${res.iban}. Now sign in.`);
      setDevOtpHint("");
      setAuthMode("login");
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    setLoading(true);
    try {
      const res = await loginUser(email, password);
      localStorage.setItem("banking_jwt", res.access_token);
      setToken(res.access_token);
      await loadAccountData(res.access_token);
    } catch (err: unknown) {
      handleAuthError(err, "Login failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleRequestReset(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    const digits = resetSsn.replace(/\D/g, "");
    if (digits.length !== 9) {
      setErrorMsg("Enter your 9-digit US SSN / TIN to verify identity.");
      return;
    }
    setLoading(true);
    try {
      const res = await requestPasswordReset(email, digits);
      setDevOtpHint(res.dev_otp_code);
      setOtpCode(res.dev_otp_code);
      setResetOtpSent(true);
      setSuccessMsg(`${res.message} (Code: ${res.dev_otp_code})`);
    } catch (err: unknown) {
      handleAuthError(err, "Reset request failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmReset(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    setLoading(true);
    try {
      const res = await confirmPasswordReset(email, otpCode, newResetPassword);
      setSuccessMsg(res.message);
      setResetOtpSent(false);
      setNewResetPassword("");
      setDevOtpHint("");
      setAuthMode("login");
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Password reset failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    setLoading(true);
    try {
      const res = await changeAccountPassword(token, currentPwd, newPwd);
      setSuccessMsg(res.message);
      setCurrentPwd("");
      setNewPwd("");
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Password change failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleCloseAccount(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    setLoading(true);
    try {
      const res = await closeBankAccount(token, closePwd, closeReason);
      localStorage.removeItem("banking_jwt");
      setToken("");
      setAccount(null);
      setClosePwd("");
      setCloseReason("");
      setAuthMode("login");
      setSuccessMsg(`${res.message} (${res.iban})`);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Account closure failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleDeposit(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    setLoading(true);
    try {
      const activeKey = depositIdemKey || createIdempotencyKey("dep");
      if (!depositIdemKey) setDepositIdemKey(activeKey);
      const res = await depositMoney(token, Number(depositAmount), depositNote, activeKey);
      setSuccessMsg(`Deposited USD ${formatUsd(res.amount)} | Ref: ${res.tx_ref}`);
      setDepositAmount("");
      setDepositNote("");
      setDepositIdemKey("");
      await loadAccountData(token);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Deposit failed");
    } finally {
      setLoading(false);
    }
  }

  function handleReviewPayment(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");
    if (!verifiedRecipient) {
      setErrorMsg("Please enter a valid Receiver Account # (IBAN) first.");
      return;
    }
    if (Number(transferAmount) <= 0) {
      setErrorMsg("Amount must be greater than $0.00.");
      return;
    }
    setTransferIdemKey(createIdempotencyKey("trf"));
    setShowPaymentConfirm(true);
  }

  async function handleConfirmAndPay() {
    if (!verifiedRecipient) return;
    setErrorMsg("");
    setSuccessMsg("");
    setLoading(true);
    try {
      const activeKey = transferIdemKey || createIdempotencyKey("trf");
      if (!transferIdemKey) setTransferIdemKey(activeKey);
      const res = await transferMoney(token, verifiedRecipient.iban, Number(transferAmount), transferNote, activeKey);
      setSuccessMsg(
        `Sent USD ${formatUsd(res.amount)} to ${verifiedRecipient.account_title} (${
          verifiedRecipient.iban
        }) | Ref: ${res.tx_ref}`
      );
      setReceiverIban("");
      setVerifiedRecipient(null);
      setTransferAmount("");
      setTransferNote("");
      setTransferIdemKey("");
      setShowPaymentConfirm(false);
      await loadAccountData(token);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Transfer failed");
    } finally {
      setLoading(false);
    }
  }

  function handleLogout() {
    localStorage.removeItem("banking_jwt");
    setToken("");
    setAccount(null);
    setReceiverIban("");
    setVerifiedRecipient(null);
    setShowPaymentConfirm(false);
    setSuccessMsg("");
    setErrorMsg("");
  }

  function copyText(value: string, label: string) {
    navigator.clipboard.writeText(value);
    setCopiedField(label);
    setTimeout(() => setCopiedField(""), 2000);
  }

  if (!token || !account) {
    return (
      <main className="min-h-screen flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-8 shadow-xl">
          <div className="flex items-center justify-between mb-1">
            <h1 className="text-2xl font-bold text-white">
              369 US Core Banking
            </h1>
            <span className="px-2 py-0.5 rounded bg-emerald-950 border border-emerald-700 text-emerald-400 text-xs font-semibold">
              USD
            </span>
          </div>
          <p className="text-sm text-slate-400 mb-6">
            Double-Entry Commercial Ledger Portal
          </p>

          <div className="grid grid-cols-4 gap-1 mb-6 bg-slate-950 p-1 rounded-lg border border-slate-800">
            {(["login", "signup", "verify", "forgot"] as AuthMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  setAuthMode(mode);
                  setErrorMsg("");
                }}
                className={`py-2 text-[11px] font-semibold uppercase rounded-md transition ${
                  authMode === mode
                    ? "bg-emerald-600 text-white"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                {mode === "verify"
                  ? "Verify"
                  : mode === "forgot"
                  ? "Forgot"
                  : mode}
              </button>
            ))}
          </div>

          {errorMsg && (
            <div className="mb-4 p-3 rounded-lg bg-red-950/70 border border-red-700 text-red-200 text-sm">
              {errorMsg}
            </div>
          )}

          {successMsg && (
            <div className="mb-4 p-3 rounded-lg bg-emerald-950/70 border border-emerald-700 text-emerald-200 text-sm">
              {successMsg}
            </div>
          )}

          {authMode === "signup" && (
            <form onSubmit={handleSignup} className="space-y-4">
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Full Legal Name (Account Title)
                </label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Sophia Bennett"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  9-Digit SSN / TIN (US KYC ID)
                </label>
                <input
                  type="text"
                  required
                  maxLength={11}
                  value={formatSsnDisplay(signupSsn)}
                  onChange={(e) =>
                    setSignupSsn(e.target.value.replace(/\D/g, "").slice(0, 9))
                  }
                  placeholder="412-88-5005"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="sophia@369ai.com"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Password (min 8 chars)
                </label>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                />
              </div>
              <button
                type="submit"
                disabled={loading || cooldownSecs > 0}
                className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-sm text-white disabled:opacity-50"
              >
                {loading ? "Opening Account..." : "Open US Checking Account"}
              </button>
            </form>
          )}

          {authMode === "verify" && (
            <form onSubmit={handleVerifyOtp} className="space-y-4">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="sophia@369ai.com"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  6-Digit Security Code{" "}
                  {devOtpHint && (
                    <span className="text-emerald-400">(Dev: {devOtpHint})</span>
                  )}
                </label>
                <input
                  type="text"
                  required
                  minLength={6}
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  placeholder="123456"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm tracking-widest"
                />
              </div>
              <button
                type="submit"
                disabled={loading || cooldownSecs > 0}
                className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-sm text-white disabled:opacity-50"
              >
                {loading ? "Verifying..." : "Verify & Activate Account #"}
              </button>
            </form>
          )}

          {authMode === "forgot" && (
            <div className="space-y-4">
              {!resetOtpSent ? (
                <form onSubmit={handleRequestReset} className="space-y-4">
                  <p className="text-xs text-slate-400">
                    Protected by 60s resend cooldown and 15-min lockout after 3 failed attempts.
                  </p>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Registered Email
                    </label>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="shahzad@369ai.com"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      9-Digit SSN / TIN (KYC Verification)
                    </label>
                    <input
                      type="text"
                      required
                      maxLength={11}
                      value={formatSsnDisplay(resetSsn)}
                      onChange={(e) =>
                        setResetSsn(e.target.value.replace(/\D/g, "").slice(0, 9))
                      }
                      placeholder="412-88-1001"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={loading || cooldownSecs > 0}
                    className="w-full py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 font-semibold text-sm text-white disabled:opacity-50"
                  >
                    {loading ? "Requesting Code..." : "Send Reset Code"}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleConfirmReset} className="space-y-4">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      6-Digit Reset Code{" "}
                      {devOtpHint && (
                        <span className="text-emerald-400">(Dev: {devOtpHint})</span>
                      )}
                    </label>
                    <input
                      type="text"
                      required
                      minLength={6}
                      maxLength={6}
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value)}
                      placeholder="123456"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm tracking-widest"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      New Password (min 8 chars)
                    </label>
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={newResetPassword}
                      onChange={(e) => setNewResetPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setResetOtpSent(false)}
                      className="py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
                    >
                      Back
                    </button>
                    <button
                      type="submit"
                      disabled={loading || cooldownSecs > 0}
                      className="py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-xs text-white disabled:opacity-50"
                    >
                      {loading ? "Resetting..." : "Set New Password"}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {authMode === "login" && (
            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="shahzad@369ai.com"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Password
                </label>
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                />
              </div>
              <button
                type="submit"
                disabled={loading || cooldownSecs > 0}
                className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-sm text-white disabled:opacity-50"
              >
                {cooldownSecs > 0 ? `Locked (${cooldownSecs}s)` : loading ? "Signing In..." : "Sign In"}
              </button>
            </form>
          )}
        </div>
      </main>
    );
  }

  const isSettled = Number(account.balance) === 0;

  return (
    <main className="max-w-5xl mx-auto p-6 space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4 bg-slate-900 border border-slate-800 rounded-2xl p-6">
        <div>
          <p className="text-xs text-slate-400 uppercase tracking-wider">
            Account Holder • {account.status}
          </p>
          <h1 className="text-xl font-bold text-white">{account.full_name}</h1>
          <p className="text-xs text-slate-400">{account.email}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {account.ssn && (
              <code className="px-2.5 py-1 rounded bg-slate-950 border border-slate-800 text-sky-400 text-xs">
                SSN: {formatSsnDisplay(account.ssn)}
              </code>
            )}
            <code className="px-2.5 py-1 rounded bg-slate-950 border border-slate-800 text-emerald-400 text-xs">
              Account # (IBAN): {account.iban}
            </code>
            <button
              type="button"
              onClick={() => copyText(account.iban, "iban")}
              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
            >
              {copiedField === "iban" ? "Copied!" : "Copy Account #"}
            </button>
          </div>
        </div>

        <div className="text-right">
          <p className="text-xs text-slate-400 uppercase">Available Balance (USD)</p>
          <p className="text-3xl font-extrabold text-emerald-400">
            USD {formatUsd(account.balance)}
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => loadAccountData(token)}
              className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={handleLogout}
              className="px-3 py-1 rounded-lg bg-red-950 hover:bg-red-900 border border-red-800 text-xs text-red-200"
            >
              Logout
            </button>
          </div>
        </div>
      </header>

      {errorMsg && (
        <div className="p-3 rounded-xl bg-red-950/70 border border-red-700 text-red-200 text-sm">
          {errorMsg}
        </div>
      )}

      {successMsg && (
        <div className="p-3 rounded-xl bg-emerald-950/70 border border-emerald-700 text-emerald-200 text-sm">
          {successMsg}
        </div>
      )}

      <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <form
          onSubmit={handleDeposit}
          className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4"
        >
          <h2 className="text-lg font-semibold text-white">
            Add Funds (USD Deposit)
          </h2>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Amount (USD $)
            </label>
            <input
              type="number"
              step="0.01"
              min="0.01"
              required
              value={depositAmount}
              onChange={(e) => setDepositAmount(e.target.value)}
              placeholder="5000.00"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Memo / Note (Optional)
            </label>
            <input
              type="text"
              value={depositNote}
              onChange={(e) => setDepositNote(e.target.value)}
              placeholder="ACH Wire Deposit"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={loading || cooldownSecs > 0}
            className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-sm text-white disabled:opacity-50"
          >
            {loading ? "Processing..." : "Deposit USD Funds"}
          </button>
        </form>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold text-white">
              Send USD (Account # / IBAN)
            </h2>
            <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">
              {showPaymentConfirm ? "Step 2: Confirm" : "Step 1: Verify"}
            </span>
          </div>

          {!showPaymentConfirm ? (
            <form onSubmit={handleReviewPayment} className="space-y-4">
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Receiver Account # (IBAN)
                </label>
                <input
                  type="text"
                  required
                  value={receiverIban}
                  onChange={(e) => setReceiverIban(e.target.value.toUpperCase())}
                  placeholder="US36BNK00000029416105131"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono tracking-wider"
                />

                {lookingUp && (
                  <p className="mt-1.5 text-xs text-slate-400">
                    Verifying Account # title...
                  </p>
                )}

                {verifiedRecipient && (
                  <div className="mt-2 p-3 rounded-lg bg-emerald-950/70 border border-emerald-700 text-xs space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-emerald-400 font-semibold">
                        Verified Account Title
                      </span>
                      <span className="text-white font-bold text-sm">
                        {verifiedRecipient.account_title}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-400">
                      <span>US KYC (SSN)</span>
                      <span className="font-mono">
                        {verifiedRecipient.masked_ssn}
                      </span>
                    </div>
                  </div>
                )}

                {lookupError && (
                  <p className="mt-1.5 text-xs text-rose-400">{lookupError}</p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Amount (USD $)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={transferAmount}
                    onChange={(e) => setTransferAmount(e.target.value)}
                    placeholder="1000.00"
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Reference Note
                  </label>
                  <input
                    type="text"
                    value={transferNote}
                    onChange={(e) => setTransferNote(e.target.value)}
                    placeholder="Invoice #104"
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loading || !verifiedRecipient}
                className="w-full py-2.5 rounded-lg bg-sky-600 hover:bg-sky-500 font-semibold text-sm text-white disabled:opacity-50"
              >
                Review & Confirm USD Payment
              </button>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-slate-950 border border-sky-700/70 space-y-2 text-sm">
                <p className="text-xs uppercase tracking-wider text-sky-400 font-semibold">
                  USD Wire Confirmation Summary
                </p>
                <div className="flex justify-between py-1 border-b border-slate-800">
                  <span className="text-slate-400">Beneficiary Name</span>
                  <span className="font-bold text-white">
                    {verifiedRecipient?.account_title}
                  </span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800">
                  <span className="text-slate-400">Account # (IBAN)</span>
                  <span className="font-mono text-xs text-slate-200">
                    {verifiedRecipient?.iban}
                  </span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800">
                  <span className="text-slate-400">US Tax ID (SSN)</span>
                  <span className="font-mono text-slate-300">
                    {verifiedRecipient?.masked_ssn}
                  </span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800">
                  <span className="text-slate-400">Transfer Amount</span>
                  <span className="font-extrabold text-emerald-400 text-base">
                    USD {formatUsd(transferAmount)}
                  </span>
                </div>
                <div className="flex justify-between py-1">
                  <span className="text-slate-400">Reference Note</span>
                  <span className="text-slate-200">{transferNote || "-"}</span>
                </div>
                <div className="flex justify-between py-1 border-t border-slate-800">
                  <span className="text-slate-400">Idempotency Key</span>
                  <span className="font-mono text-[11px] text-emerald-400">{transferIdemKey ? `${transferIdemKey.slice(0, 22)}...` : "-"}</span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  disabled={loading || cooldownSecs > 0}
                  onClick={() => { setShowPaymentConfirm(false); setTransferIdemKey(""); }}
                  className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-semibold text-sm text-slate-200"
                >
                  Edit / Cancel
                </button>
                <button
                  type="button"
                  disabled={loading || cooldownSecs > 0}
                  onClick={handleConfirmAndPay}
                  className="py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-sm text-white disabled:opacity-50"
                >
                  {loading ? "Sending..." : "Confirm & Pay USD"}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
        <h2 className="text-lg font-semibold text-white mb-4">
          USD Ledger Statement (Passbook)
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-xs uppercase">
                <th className="py-3 px-2">Type</th>
                <th className="py-3 px-2">Reference</th>
                <th className="py-3 px-2">Description</th>
                <th className="py-3 px-2">Counterparty Account #</th>
                <th className="py-3 px-2 text-right">Amount (USD)</th>
                <th className="py-3 px-2 text-right">Balance After (USD)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {account.transactions.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-500">
                    No USD transactions recorded yet.
                  </td>
                </tr>
              ) : (
                account.transactions.map((tx) => (
                  <tr
                    key={`${tx.tx_ref}-${tx.type}`}
                    className="hover:bg-slate-800/40"
                  >
                    <td className="py-3 px-2">
                      <span
                        className={`px-2 py-0.5 rounded text-xs font-semibold ${
                          tx.type === "CREDIT"
                            ? "bg-emerald-950 text-emerald-400 border border-emerald-800"
                            : "bg-rose-950 text-rose-400 border border-rose-800"
                        }`}
                      >
                        {tx.type}
                      </span>
                    </td>
                    <td className="py-3 px-2 font-mono text-xs text-slate-300">
                      {tx.tx_ref}
                    </td>
                    <td className="py-3 px-2 text-slate-200">
                      {tx.description || "-"}
                    </td>
                    <td className="py-3 px-2 font-mono text-xs text-slate-400">
                      {tx.counterparty_iban || "ACH DEPOSIT"}
                    </td>
                    <td
                      className={`py-3 px-2 text-right font-semibold ${
                        tx.type === "CREDIT"
                          ? "text-emerald-400"
                          : "text-rose-400"
                      }`}
                    >
                      {tx.type === "CREDIT" ? "+" : "-"}
                      {formatUsd(tx.amount)}
                    </td>
                    <td className="py-3 px-2 text-right font-mono text-slate-200">
                      {formatUsd(tx.balance_after)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <form
          onSubmit={handleChangePassword}
          className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4"
        >
          <div>
            <h2 className="text-lg font-semibold text-white">Change Password</h2>
            <p className="text-xs text-slate-400">
              60-minute cooldown between updates • 3-attempt lockout protection
            </p>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Current Password
            </label>
            <input
              type="password"
              required
              value={currentPwd}
              onChange={(e) => setCurrentPwd(e.target.value)}
              placeholder="••••••••"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              New Password (min 8 chars)
            </label>
            <input
              type="password"
              required
              minLength={8}
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              placeholder="••••••••"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={loading || cooldownSecs > 0}
            className="w-full py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 font-semibold text-sm text-white disabled:opacity-50"
          >
            {loading ? "Updating..." : "Update Password"}
          </button>
        </form>

        <form
          onSubmit={handleCloseAccount}
          className="bg-slate-900 border border-red-950/80 rounded-2xl p-6 space-y-4"
        >
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold text-white">
                Close Bank Account
              </h2>
              <p className="text-xs text-slate-400">
                Requires full settlement ($0.00 balance) • Ledger stays archived
              </p>
            </div>
            <span
              className={`px-2 py-0.5 rounded text-xs font-semibold ${
                isSettled
                  ? "bg-emerald-950 text-emerald-400 border border-emerald-700"
                  : "bg-amber-950 text-amber-300 border border-amber-700"
              }`}
            >
              {isSettled ? "Settled ($0.00)" : "Unsettled"}
            </span>
          </div>

          {!isSettled && (
            <div className="p-3 rounded-lg bg-amber-950/50 border border-amber-800/70 text-amber-200 text-xs">
              Remaining balance: <strong>USD {formatUsd(account.balance)}</strong>. Transfer all funds to another account before closing.
            </div>
          )}

          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Confirm Password
            </label>
            <input
              type="password"
              required
              disabled={!isSettled}
              value={closePwd}
              onChange={(e) => setClosePwd(e.target.value)}
              placeholder="••••••••"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm disabled:opacity-40"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              Closure Reason (Optional)
            </label>
            <input
              type="text"
              disabled={!isSettled}
              value={closeReason}
              onChange={(e) => setCloseReason(e.target.value)}
              placeholder="Full settlement completed"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm disabled:opacity-40"
            />
          </div>
          <button
            type="submit"
            disabled={loading || !isSettled}
            className="w-full py-2.5 rounded-lg bg-red-900 hover:bg-red-800 border border-red-700 font-semibold text-sm text-white disabled:opacity-40"
          >
            {isSettled
              ? "Settle & Permanently Close Account"
              : "Settle Balance to $0.00 First"}
          </button>
        </form>
      </section>
    </main>
  );
}
