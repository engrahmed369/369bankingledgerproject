"use client";

import React, { useEffect, useState } from "react";
import {
  ApiError,
  confirmPasswordReset,
  loginUser,
  requestPasswordReset,
  signupUser,
  verifyUserOtp,
} from "../lib/api";

type AuthMode = "login" | "signup" | "verify" | "forgot" | "reset";

interface Props {
  onAuthenticated: (token: string) => void;
}

const LOGIN_LOCK_KEY = "b369_login_lock_until";
const OTP_LOCK_KEY = "b369_otp_lock_until";

function remainingFromStorage(key: string): number {
  if (typeof window === "undefined") return 0;
  const until = Number(localStorage.getItem(key) || "0");
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

function parseSecondsFromError(err: unknown): number | null {
  if (err instanceof ApiError && err.retryAfter && err.retryAfter > 0) {
    return Math.ceil(err.retryAfter);
  }
  const msg = err instanceof Error ? err.message : "";
  const secMatch = msg.match(/(\d+)\s*s\b/i);
  if (secMatch) return Number(secMatch[1]);
  const minMatch = msg.match(/(\d+)\s*min/i);
  if (minMatch) return Number(minMatch[1]) * 60;
  return null;
}

function EyeIcon({ visible }: { visible: boolean }) {
  return visible ? (
    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12s3.75-7.5 9.75-7.5S21.75 12 21.75 12s-3.75 7.5-9.75 7.5S2.25 12 2.25 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ) : (
    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 3l18 18M10.58 10.58A3 3 0 0013.42 13.42M9.88 5.09A9.77 9.77 0 0112 4.5c6 0 9.75 7.5 9.75 7.5a17.6 17.6 0 01-4.08 4.94M6.61 6.61A17.4 17.4 0 002.25 12s3.75 7.5 9.75 7.5a9.8 9.8 0 004.12-.9" />
    </svg>
  );
}

export default function AuthPortal({ onAuthenticated }: Props) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [ssn, setSsn] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [showPass, setShowPass] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [loginLock, setLoginLock] = useState(0);
  const [otpLock, setOtpLock] = useState(0);

  useEffect(() => {
    setLoginLock(remainingFromStorage(LOGIN_LOCK_KEY));
    setOtpLock(remainingFromStorage(OTP_LOCK_KEY));
    const timer = setInterval(() => {
      setLoginLock(remainingFromStorage(LOGIN_LOCK_KEY));
      setOtpLock(remainingFromStorage(OTP_LOCK_KEY));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  function setHardLock(storageKey: string, seconds: number) {
    const secs = Math.max(1, Math.ceil(seconds));
    localStorage.setItem(storageKey, String(Date.now() + secs * 1000));
    if (storageKey === LOGIN_LOCK_KEY) setLoginLock(secs);
    else setOtpLock(secs);
  }

  function switchMode(next: AuthMode) {
    setError("");
    setInfo("");
    setShowPass(false);
    setMode(next);
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    if (loginLock > 0) return;
    setError("");
    setInfo("");
    setLoading(true);
    try {
      const res = await loginUser(email.trim(), password);
      onAuthenticated(res.access_token);
    } catch (err) {
      const secs = parseSecondsFromError(err);
      if (secs && err instanceof ApiError && err.status === 429) {
        setHardLock(LOGIN_LOCK_KEY, secs);
      }
      setError(err instanceof Error ? err.message : "Unable to sign in");
    } finally {
      setLoading(false);
    }
  }

  async function handleSignup(e: React.FormEvent) {
    e.preventDefault();
    if (otpLock > 0) return;
    setError("");
    setInfo("");
    setLoading(true);
    try {
      const res = await signupUser(email.trim(), password, fullName.trim(), ssn.trim());
      setHardLock(OTP_LOCK_KEY, res.cooldown_seconds || 60);
      setInfo(res.message);
      setOtpCode("");
      setMode("verify");
    } catch (err) {
      const secs = parseSecondsFromError(err);
      if (secs && err instanceof ApiError && err.status === 429) {
        setHardLock(OTP_LOCK_KEY, secs);
      }
      setError(err instanceof Error ? err.message : "Account creation failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setInfo("");
    setLoading(true);
    try {
      const res = await verifyUserOtp(email.trim(), otpCode.trim());
      setInfo(`${res.message} Account #: ${res.iban}`);
      setPassword("");
      setOtpCode("");
      setMode("login");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleForgot(e: React.FormEvent) {
    e.preventDefault();
    if (otpLock > 0) return;
    setError("");
    setInfo("");
    setLoading(true);
    try {
      const res = await requestPasswordReset(email.trim());
      setHardLock(OTP_LOCK_KEY, res.cooldown_seconds || 60);
      setInfo(res.message);
      setOtpCode("");
      setNewPassword("");
      setMode("reset");
    } catch (err) {
      const secs = parseSecondsFromError(err);
      if (secs && err instanceof ApiError && err.status === 429) {
        setHardLock(OTP_LOCK_KEY, secs);
      }
      setError(err instanceof Error ? err.message : "Could not send reset code");
    } finally {
      setLoading(false);
    }
  }

  async function handleReset(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setInfo("");
    setLoading(true);
    try {
      const res = await confirmPasswordReset(email.trim(), otpCode.trim(), newPassword);
      setInfo(res.message);
      setPassword("");
      setNewPassword("");
      setOtpCode("");
      setMode("login");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Password reset failed");
    } finally {
      setLoading(false);
    }
  }

  const inputClass =
    "w-full h-12 rounded-lg border border-[#CBD5E1] bg-white px-4 text-[15px] text-[#0A2540] outline-none transition focus:border-[#4F46E5] focus:ring-2 focus:ring-[#4F46E5]/15";
  const labelClass = "block text-[13px] font-medium text-[#425466] mb-1.5";
  const primaryBtn =
    "w-full h-12 rounded-lg bg-gradient-to-r from-[#7C3AED] via-[#4F46E5] to-[#2563EB] text-white font-semibold text-[15px] shadow-sm transition hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed";

  return (
    <div className="min-h-screen w-full grid grid-cols-1 lg:grid-cols-2 bg-white">
      {/* Left Column — Clean White Payoneer-Style Auth Panel */}
      <div className="flex flex-col justify-between px-6 sm:px-14 lg:px-20 py-10 bg-white">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-7 w-7 rounded-full border-[3px] border-[#4F46E5] items-center justify-center">
            <span className="h-2.5 w-2.5 rounded-full bg-[#2563EB]" />
          </span>
          <span className="text-[20px] font-bold tracking-tight text-[#0A2540]">
            369 Banking
          </span>
        </div>

        <div className="w-full max-w-[390px] mx-auto my-10">
          {mode === "login" && (
            <>
              <h1 className="text-[32px] font-bold tracking-tight text-[#0A2540]">Welcome back</h1>
              <p className="mt-1.5 text-[15px] text-[#425466]">
                New to 369 Banking?{" "}
                <button type="button" onClick={() => switchMode("signup")} className="font-semibold text-[#1D4ED8] hover:underline">
                  Sign up
                </button>
              </p>
            </>
          )}
          {mode === "signup" && (
            <>
              <h1 className="text-[30px] font-bold tracking-tight text-[#0A2540]">Open a US account</h1>
              <p className="mt-1.5 text-[15px] text-[#425466]">
                Already have an account?{" "}
                <button type="button" onClick={() => switchMode("login")} className="font-semibold text-[#1D4ED8] hover:underline">
                  Sign in
                </button>
              </p>
            </>
          )}
          {mode === "verify" && (
            <>
              <h1 className="text-[28px] font-bold tracking-tight text-[#0A2540]">Verify your email</h1>
              <p className="mt-1.5 text-[14px] text-[#425466]">
                Enter the 6-digit code sent to your email. Codes expire in 5 minutes and older codes are invalidated automatically.
              </p>
            </>
          )}
          {mode === "forgot" && (
            <>
              <h1 className="text-[28px] font-bold tracking-tight text-[#0A2540]">Forgot password</h1>
              <p className="mt-1.5 text-[14px] text-[#425466]">
                Enter your registered email to receive a single-use 5-minute reset code.
              </p>
            </>
          )}
          {mode === "reset" && (
            <>
              <h1 className="text-[28px] font-bold tracking-tight text-[#0A2540]">Set new password</h1>
              <p className="mt-1.5 text-[14px] text-[#425466]">
                Enter the 6-digit security code from your email and choose a new password.
              </p>
            </>
          )}

          {error && (
            <div className="mt-5 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-[13px] text-rose-700">
              {error}
            </div>
          )}
          {info && (
            <div className="mt-5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-[13px] text-emerald-800">
              {info}
            </div>
          )}

          {mode === "login" && (
            <form onSubmit={handleLogin} className="mt-7 space-y-4" autoComplete="off">
              <div>
                <label className={labelClass}>Email</label>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} autoComplete="off" />
              </div>
              <div>
                <label className={labelClass}>Password</label>
                <div className="relative">
                  <input
                    type={showPass ? "text" : "password"}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className={`${inputClass} pr-12`}
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPass((v) => !v)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#0A2540]"
                    aria-label="Toggle password visibility"
                  >
                    <EyeIcon visible={showPass} />
                  </button>
                </div>
                <div className="mt-2 flex items-center justify-between">
                  <button type="button" onClick={() => switchMode("forgot")} className="text-[13px] font-semibold text-[#1D4ED8] hover:underline">
                    Forgot password?
                  </button>
                  <button type="button" onClick={() => switchMode("verify")} className="text-[13px] text-[#64748B] hover:text-[#0A2540]">
                    Verify OTP
                  </button>
                </div>
              </div>
              <div className="pt-2">
                <button type="submit" disabled={loading || loginLock > 0} className={primaryBtn}>
                  {loginLock > 0 ? `Locked (${loginLock}s)` : loading ? "Signing in..." : "Sign in"}
                </button>
              </div>
            </form>
          )}

          {mode === "signup" && (
            <form onSubmit={handleSignup} className="mt-7 space-y-4" autoComplete="off">
              <div>
                <label className={labelClass}>Full legal name</label>
                <input type="text" required value={fullName} onChange={(e) => setFullName(e.target.value)} className={inputClass} autoComplete="off" />
              </div>
              <div>
                <label className={labelClass}>9-digit SSN / TIN</label>
                <input type="text" required maxLength={11} value={ssn} onChange={(e) => setSsn(e.target.value)} className={inputClass} autoComplete="off" />
              </div>
              <div>
                <label className={labelClass}>Email</label>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} autoComplete="off" />
              </div>
              <div>
                <label className={labelClass}>Password (min 8 characters)</label>
                <div className="relative">
                  <input
                    type={showPass ? "text" : "password"}
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className={`${inputClass} pr-12`}
                    autoComplete="new-password"
                  />
                  <button type="button" onClick={() => setShowPass((v) => !v)} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#0A2540]">
                    <EyeIcon visible={showPass} />
                  </button>
                </div>
              </div>
              <div className="pt-2">
                <button type="submit" disabled={loading || otpLock > 0} className={primaryBtn}>
                  {otpLock > 0 ? `Wait (${otpLock}s)` : loading ? "Creating account..." : "Create US checking account"}
                </button>
              </div>
            </form>
          )}

          {mode === "verify" && (
            <form onSubmit={handleVerify} className="mt-7 space-y-4" autoComplete="off">
              <div>
                <label className={labelClass}>Email</label>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} autoComplete="off" />
              </div>
              <div>
                <label className={labelClass}>6-digit verification code</label>
                <input type="text" required maxLength={6} value={otpCode} onChange={(e) => setOtpCode(e.target.value)} className={`${inputClass} font-mono tracking-[0.25em]`} autoComplete="off" />
              </div>
              <div className="pt-2 space-y-3">
                <button type="submit" disabled={loading} className={primaryBtn}>
                  {loading ? "Verifying..." : "Verify & activate account"}
                </button>
                <button type="button" onClick={() => switchMode("login")} className="w-full text-[14px] font-medium text-[#1D4ED8] hover:underline">
                  Back to sign in
                </button>
              </div>
            </form>
          )}

          {mode === "forgot" && (
            <form onSubmit={handleForgot} className="mt-7 space-y-4" autoComplete="off">
              <div>
                <label className={labelClass}>Registered email</label>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} autoComplete="off" />
              </div>
              <div className="pt-2 space-y-3">
                <button type="submit" disabled={loading || otpLock > 0} className={primaryBtn}>
                  {otpLock > 0 ? `Request locked (${otpLock}s)` : loading ? "Sending code..." : "Send reset code"}
                </button>
                <button type="button" onClick={() => switchMode("login")} className="w-full text-[14px] font-medium text-[#1D4ED8] hover:underline">
                  Back to sign in
                </button>
              </div>
            </form>
          )}

          {mode === "reset" && (
            <form onSubmit={handleReset} className="mt-7 space-y-4" autoComplete="off">
              <div>
                <label className={labelClass}>Email</label>
                <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} autoComplete="off" />
              </div>
              <div>
                <label className={labelClass}>6-digit reset code</label>
                <input type="text" required maxLength={6} value={otpCode} onChange={(e) => setOtpCode(e.target.value)} className={`${inputClass} font-mono tracking-[0.25em]`} autoComplete="off" />
              </div>
              <div>
                <label className={labelClass}>New password (min 8 characters)</label>
                <div className="relative">
                  <input
                    type={showPass ? "text" : "password"}
                    required
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    className={`${inputClass} pr-12`}
                    autoComplete="new-password"
                  />
                  <button type="button" onClick={() => setShowPass((v) => !v)} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#0A2540]">
                    <EyeIcon visible={showPass} />
                  </button>
                </div>
              </div>
              <div className="pt-2 space-y-3">
                <button type="submit" disabled={loading} className={primaryBtn}>
                  {loading ? "Updating password..." : "Update password"}
                </button>
                <div className="flex items-center justify-between text-[13px]">
                  <button
                    type="button"
                    disabled={otpLock > 0}
                    onClick={() => switchMode("forgot")}
                    className="font-medium text-[#1D4ED8] hover:underline disabled:text-slate-400 disabled:no-underline"
                  >
                    {otpLock > 0 ? `Resend available in ${otpLock}s` : "Request a new code"}
                  </button>
                  <button type="button" onClick={() => switchMode("login")} className="text-[#64748B] hover:text-[#0A2540]">
                    Sign in
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>

        <footer className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[13px] text-[#64748B]">
          <span>&copy; 2026 369 Banking</span>
          <span>English (US)</span>
          <span>Privacy</span>
          <span>Terms</span>
        </footer>
      </div>

      {/* Right Column — Clean Banking Brand Panel */}
      <div className="hidden lg:flex flex-col justify-center px-16 xl:px-24 bg-[#F7F9FC] border-l border-[#E3E8EE] relative overflow-hidden">
        <div className="pointer-events-none absolute -bottom-40 -right-32 h-[540px] w-[540px] rounded-full bg-gradient-to-tr from-[#635BFF]/15 via-[#3B82F6]/10 to-transparent" />
        <div className="pointer-events-none absolute top-16 right-16 h-40 w-40 rounded-full bg-[#2563EB]/5" />
        <div className="relative max-w-md">
          <h2 className="text-[40px] leading-[1.14] font-bold tracking-tight text-[#0A2540]">
            Banking built for global business.
          </h2>
          <p className="mt-4 text-[17px] leading-relaxed text-[#425466]">
            Send USD transfers, verify recipient accounts before you pay, and manage your business cash flow from one clean account.
          </p>

          <div className="mt-10 space-y-4 text-[14px] text-[#425466]">
            <div className="flex items-center gap-3">
              <span className="h-2 w-2 rounded-full bg-[#4F46E5]" />
              <span>Instant USD transfers with zero hidden fees</span>
            </div>
            <div className="flex items-center gap-3">
              <span className="h-2 w-2 rounded-full bg-[#4F46E5]" />
              <span>Real-time account holder name verification</span>
            </div>
            <div className="flex items-center gap-3">
              <span className="h-2 w-2 rounded-full bg-[#4F46E5]" />
              <span>24/7 account monitoring and email security alerts</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
