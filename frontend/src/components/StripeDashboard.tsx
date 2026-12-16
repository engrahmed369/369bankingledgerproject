"use client";

import React, { useMemo, useState } from "react";
import {
  AccountLookupResponse,
  AccountSummary,
  changeAccountPassword,
  closeBankAccount,
  depositMoney,
  lookupAccountByNumber,
  transferMoney,
} from "../lib/api";

type NavTab = "home" | "transfers" | "deposits" | "transactions" | "settings";

interface Props {
  token: string;
  account: AccountSummary;
  onRefresh: () => Promise<void>;
  onLogout: () => void;
}

function fmtUsd(val: string | number): string {
  const num = Number(val || 0);
  return num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function maskSsn(ssn: string): string {
  const digits = (ssn || "").replace(/\D/g, "");
  return digits.length >= 4 ? `***-**-${digits.slice(-4)}` : "***-**-****";
}

function makeIdemKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function StripeDashboard({ token, account, onRefresh, onLogout }: Props) {
  const [tab, setTab] = useState<NavTab>("home");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Transfer state
  const [receiverIban, setReceiverIban] = useState("");
  const [verified, setVerified] = useState<AccountLookupResponse | null>(null);
  const [transferAmt, setTransferAmt] = useState("");
  const [transferNote, setTransferNote] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [transferIdemKey, setTransferIdemKey] = useState("");

  // Deposit state
  const [depositAmt, setDepositAmt] = useState("");
  const [depositNote, setDepositNote] = useState("");
  const [depositIdemKey, setDepositIdemKey] = useState("");

  // Ledger filter state
  const [txFilter, setTxFilter] = useState<"ALL" | "CREDIT" | "DEBIT">("ALL");
  const [txQuery, setTxQuery] = useState("");

  // Settings state
  const [curPass, setCurPass] = useState("");
  const [nextPass, setNextPass] = useState("");
  const [closePass, setClosePass] = useState("");
  const [closeReason, setCloseReason] = useState("");

  const stats = useMemo(() => {
    let credits = 0;
    let debits = 0;
    for (const tx of account.transactions) {
      if (tx.type === "CREDIT") credits += Number(tx.amount);
      else debits += Number(tx.amount);
    }
    return { credits, debits, count: account.transactions.length };
  }, [account.transactions]);

  const filteredTx = useMemo(() => {
    const q = txQuery.trim().toLowerCase();
    return account.transactions.filter((tx) => {
      if (txFilter !== "ALL" && tx.type !== txFilter) return false;
      if (!q) return true;
      return (
        tx.tx_ref.toLowerCase().includes(q) ||
        (tx.description || "").toLowerCase().includes(q) ||
        (tx.counterparty_iban || "").toLowerCase().includes(q)
      );
    });
  }, [account.transactions, txFilter, txQuery]);

  function openTab(next: NavTab) {
    setError("");
    setNotice("");
    setTab(next);
  }

  function copyIban() {
    navigator.clipboard.writeText(account.iban);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  async function handleVerifyRecipient() {
    setError("");
    setNotice("");
    if (!receiverIban.trim()) {
      setError("Enter a US Account # (IBAN) to verify.");
      return;
    }
    setBusy(true);
    try {
      const res = await lookupAccountByNumber(token, receiverIban);
      if (res.is_self) {
        setVerified(null);
        setError("You cannot transfer funds to your own account.");
      } else {
        setVerified(res);
      }
    } catch (err) {
      setVerified(null);
      setError(err instanceof Error ? err.message : "Account lookup failed");
    } finally {
      setBusy(false);
    }
  }

  function handleStartReview(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    if (!verified) {
      setError("Verify the recipient Account # first.");
      return;
    }
    if (!transferAmt || Number(transferAmt) <= 0) {
      setError("Enter a valid USD amount greater than $0.00.");
      return;
    }
    setTransferIdemKey(makeIdemKey("trf"));
    setReviewing(true);
  }

  async function handleConfirmTransfer() {
    if (!verified) return;
    setError("");
    setNotice("");
    setBusy(true);
    const key = transferIdemKey || makeIdemKey("trf");
    if (!transferIdemKey) setTransferIdemKey(key);
    try {
      const res = await transferMoney(token, verified.iban, Number(transferAmt), transferNote, key);
      setNotice(
        `Sent $${fmtUsd(res.amount)} to ${verified.account_title} (${res.tx_ref})${
          res.idempotent_replay ? " — Duplicate prevented" : ""
        }`
      );
      setReceiverIban("");
      setVerified(null);
      setTransferAmt("");
      setTransferNote("");
      setTransferIdemKey("");
      setReviewing(false);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Transfer failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleDeposit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    if (!depositAmt || Number(depositAmt) <= 0) {
      setError("Enter a valid USD deposit amount.");
      return;
    }
    setBusy(true);
    const key = depositIdemKey || makeIdemKey("dep");
    if (!depositIdemKey) setDepositIdemKey(key);
    try {
      const res = await depositMoney(token, Number(depositAmt), depositNote, key);
      setNotice(`Deposited $${fmtUsd(res.amount)} (${res.tx_ref})`);
      setDepositAmt("");
      setDepositNote("");
      setDepositIdemKey("");
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Deposit failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePass(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const res = await changeAccountPassword(token, curPass, nextPass);
      setNotice(res.message);
      setCurPass("");
      setNextPass("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change password");
    } finally {
      setBusy(false);
    }
  }

  async function handleCloseAccount(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const res = await closeBankAccount(token, closePass, closeReason);
      setNotice(res.message);
      setClosePass("");
      setCloseReason("");
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not close account");
    } finally {
      setBusy(false);
    }
  }

  const isClosed = account.status === "CLOSED";
  const inputCls =
    "w-full h-10 rounded-md border border-[#CBD5E1] bg-white px-3 text-[14px] text-[#0A2540] outline-none focus:border-[#635BFF] focus:ring-2 focus:ring-[#635BFF]/15";
  const btnPrimary =
    "inline-flex items-center justify-center h-10 px-4 rounded-md bg-[#635BFF] text-white text-[14px] font-medium hover:bg-[#5851DF] disabled:opacity-50 disabled:cursor-not-allowed transition";
  const btnSecondary =
    "inline-flex items-center justify-center h-10 px-4 rounded-md border border-[#D8DEE6] bg-white text-[#0A2540] text-[14px] font-medium hover:bg-[#F7F8FA] disabled:opacity-50 transition";

  const navItems: { id: NavTab; label: string }[] = [
    { id: "home", label: "Home" },
    { id: "transfers", label: "Transfers" },
    { id: "deposits", label: "Deposits" },
    { id: "transactions", label: "Transactions" },
    { id: "settings", label: "Settings" },
  ];

  const pageTitle: Record<NavTab, string> = {
    home: "Home",
    transfers: "Transfers",
    deposits: "Deposits",
    transactions: "Transactions",
    settings: "Settings",
  };

  return (
    <div className="min-h-screen flex bg-white text-[#0A2540]">
      {/* Stripe-Style Left Sidebar */}
      <aside className="w-60 shrink-0 border-r border-[#E3E8EE] bg-[#F7F8FA] flex flex-col justify-between">
        <div>
          <div className="h-14 px-5 flex items-center gap-2.5 border-b border-[#E3E8EE]">
            <span className="h-6 w-6 rounded-md bg-[#0A2540] text-white text-[11px] font-bold flex items-center justify-center">
              369
            </span>
            <div className="min-w-0">
              <p className="text-[14px] font-semibold text-[#0A2540] truncate">{account.full_name}</p>
            </div>
          </div>

          <nav className="p-3 space-y-0.5">
            {navItems.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => openTab(item.id)}
                  className={`w-full text-left px-3 py-2 rounded-md text-[14px] font-medium transition ${
                    active
                      ? "bg-white text-[#635BFF] shadow-xs border border-[#E3E8EE]"
                      : "text-[#425466] hover:bg-[#EEF1F5] hover:text-[#0A2540]"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="p-4 border-t border-[#E3E8EE] space-y-3">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-[#697386] truncate pr-2">{account.email}</span>
            <span className={`inline-flex items-center gap-1 font-medium ${isClosed ? "text-rose-600" : "text-emerald-700"}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${isClosed ? "bg-rose-500" : "bg-emerald-500"}`} />
              {account.status}
            </span>
          </div>
          <button type="button" onClick={onLogout} className="w-full h-9 rounded-md border border-[#D8DEE6] bg-white text-[13px] font-medium text-[#425466] hover:text-[#0A2540] hover:bg-[#F7F8FA]">
            Sign out
          </button>
        </div>
      </aside>

      {/* Main Stripe Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 border-b border-[#E3E8EE] px-8 flex items-center justify-between bg-white">
          <h1 className="text-[16px] font-semibold text-[#0A2540]">{pageTitle[tab]}</h1>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={copyIban}
              className="hidden sm:inline-flex items-center gap-2 h-8 px-3 rounded-md border border-[#E3E8EE] bg-[#FAFBFD] text-[12px] font-mono text-[#425466] hover:border-[#CBD5E1]"
              title="Copy Account Number"
            >
              <span>{account.iban}</span>
              <span className="font-sans font-medium text-[#635BFF]">{copied ? "Copied" : "Copy"}</span>
            </button>
            <button type="button" onClick={() => openTab("transfers")} disabled={isClosed} className="h-8 px-3.5 rounded-md bg-[#635BFF] text-white text-[13px] font-medium hover:bg-[#5851DF] disabled:opacity-50">
              + New transfer
            </button>
          </div>
        </header>

        <main className="flex-1 max-w-5xl w-full mx-auto px-8 py-8 space-y-8">
          {error && (
            <div className="rounded-md border border-rose-200 bg-rose-50 px-4 py-3 text-[13px] text-rose-700">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-[13px] text-emerald-800">
              {notice}
            </div>
          )}

          {/* HOME TAB */}
          {tab === "home" && (
            <>
              <section>
                <p className="text-[13px] font-medium text-[#697386]">Available balance (USD)</p>
                <p className="mt-1 text-[36px] font-semibold tracking-tight text-[#0A2540] tabular-nums">
                  ${fmtUsd(account.balance)}
                </p>

                <div className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-[#E3E8EE] pt-6">
                  <div>
                    <p className="text-[12px] font-medium text-[#697386]">Total credits</p>
                    <p className="mt-1 text-[18px] font-semibold text-[#0A2540] tabular-nums">${fmtUsd(stats.credits)}</p>
                  </div>
                  <div>
                    <p className="text-[12px] font-medium text-[#697386]">Total debits</p>
                    <p className="mt-1 text-[18px] font-semibold text-[#0A2540] tabular-nums">${fmtUsd(stats.debits)}</p>
                  </div>
                  <div>
                    <p className="text-[12px] font-medium text-[#697386]">Total transactions</p>
                    <p className="mt-1 text-[18px] font-semibold text-[#0A2540] tabular-nums">{stats.count}</p>
                  </div>
                </div>
              </section>

              <section className="rounded-lg border border-[#E3E8EE] bg-[#FAFBFD] p-5 grid grid-cols-1 sm:grid-cols-4 gap-4 text-[13px]">
                <div>
                  <p className="text-[#697386]">Account holder</p>
                  <p className="mt-0.5 font-medium text-[#0A2540]">{account.full_name}</p>
                </div>
                <div className="sm:col-span-2">
                  <p className="text-[#697386]">US Account # (IBAN)</p>
                  <p className="mt-0.5 font-mono text-[#0A2540]">{account.iban}</p>
                </div>
                <div>
                  <p className="text-[#697386]">Verified SSN / TIN</p>
                  <p className="mt-0.5 font-mono text-[#0A2540]">{maskSsn(account.ssn)}</p>
                </div>
              </section>

              <section>
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-[15px] font-semibold text-[#0A2540]">Recent transactions</h2>
                  <button type="button" onClick={() => openTab("transactions")} className="text-[13px] font-medium text-[#635BFF] hover:underline">
                    View all
                  </button>
                </div>
                <div className="overflow-x-auto border border-[#E3E8EE] rounded-lg">
                  <table className="w-full text-left border-collapse text-[13px]">
                    <thead>
                      <tr className="border-b border-[#E3E8EE] bg-[#FAFBFD] text-[11px] uppercase tracking-wider text-[#697386]">
                        <th className="py-2.5 px-4 font-semibold">Amount</th>
                        <th className="py-2.5 px-4 font-semibold">Type</th>
                        <th className="py-2.5 px-4 font-semibold">Description</th>
                        <th className="py-2.5 px-4 font-semibold">Reference</th>
                        <th className="py-2.5 px-4 font-semibold text-right">Date</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E3E8EE]">
                      {account.transactions.slice(0, 8).map((tx) => (
                        <tr key={`${tx.tx_ref}-${tx.type}`} className="hover:bg-[#FAFBFD]">
                          <td className="py-3 px-4 font-semibold tabular-nums">
                            {tx.type === "CREDIT" ? "+" : "-"}${fmtUsd(tx.amount)}
                          </td>
                          <td className="py-3 px-4">
                            <span className={`inline-flex px-2 py-0.5 rounded text-[11px] font-medium ${tx.type === "CREDIT" ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-[#425466]"}`}>
                              {tx.type === "CREDIT" ? "Credit" : "Debit"}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-[#425466]">{tx.description || "-"}</td>
                          <td className="py-3 px-4 font-mono text-[12px] text-[#697386]">{tx.tx_ref}</td>
                          <td className="py-3 px-4 text-right text-[#697386] whitespace-nowrap">{fmtDate(tx.created_at)}</td>
                        </tr>
                      ))}
                      {account.transactions.length === 0 && (
                        <tr>
                          <td colSpan={5} className="py-8 text-center text-[#697386]">No transactions yet.</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          {/* TRANSFERS TAB */}
          {tab === "transfers" && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
              <div className="lg:col-span-2 rounded-lg border border-[#E3E8EE] p-6 space-y-5">
                <div>
                  <h2 className="text-[16px] font-semibold">Send USD wire transfer</h2>
                  <p className="text-[13px] text-[#697386] mt-0.5">Verify the recipient Account # before confirming payment.</p>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-[13px] font-medium text-[#425466]">Recipient US Account # (IBAN)</label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={receiverIban}
                      onChange={(e) => {
                        setReceiverIban(e.target.value);
                        setVerified(null);
                        setReviewing(false);
                        setTransferIdemKey("");
                      }}
                      className={`${inputCls} font-mono`}
                      autoComplete="off"
                    />
                    <button type="button" onClick={handleVerifyRecipient} disabled={busy || isClosed} className={btnSecondary}>
                      Verify
                    </button>
                  </div>
                </div>

                {verified && (
                  <div className="rounded-md border border-emerald-200 bg-emerald-50/70 p-4 text-[13px] flex items-center justify-between">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">Verified Recipient</p>
                      <p className="font-semibold text-[#0A2540] mt-0.5">{verified.account_title}</p>
                      <p className="font-mono text-[12px] text-[#425466]">{verified.iban} · SSN {verified.masked_ssn}</p>
                    </div>
                  </div>
                )}

                {!reviewing ? (
                  <form onSubmit={handleStartReview} className="space-y-4">
                    <div>
                      <label className="block text-[13px] font-medium text-[#425466] mb-1.5">Amount (USD)</label>
                      <input type="number" step="0.01" min="0.01" value={transferAmt} onChange={(e) => setTransferAmt(e.target.value)} className={`${inputCls} tabular-nums`} />
                    </div>
                    <div>
                      <label className="block text-[13px] font-medium text-[#425466] mb-1.5">Reference note (optional)</label>
                      <input type="text" value={transferNote} onChange={(e) => setTransferNote(e.target.value)} className={inputCls} />
                    </div>
                    <button type="submit" disabled={!verified || busy || isClosed} className={btnPrimary}>
                      Review transfer
                    </button>
                  </form>
                ) : (
                  <div className="rounded-lg border border-[#E3E8EE] bg-[#FAFBFD] p-5 space-y-3 text-[13px]">
                    <p className="font-semibold text-[#0A2540]">Confirm transfer details</p>
                    <div className="flex justify-between border-b border-[#E3E8EE] pb-2">
                      <span className="text-[#697386]">Recipient</span>
                      <span className="font-medium">{verified?.account_title}</span>
                    </div>
                    <div className="flex justify-between border-b border-[#E3E8EE] pb-2">
                      <span className="text-[#697386]">Amount</span>
                      <span className="font-semibold tabular-nums">${fmtUsd(transferAmt)} USD</span>
                    </div>
                    <div className="flex justify-between pb-1">
                      <span className="text-[#697386]">Reference</span>
                      <span>{transferNote || "-"}</span>
                    </div>
                    <div className="flex gap-3 pt-2">
                      <button type="button" onClick={handleConfirmTransfer} disabled={busy} className={btnPrimary}>
                        {busy ? "Settling..." : "Confirm & send USD"}
                      </button>
                      <button type="button" onClick={() => { setReviewing(false); setTransferIdemKey(""); }} className={btnSecondary}>
                        Edit
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-[#E3E8EE] bg-[#FAFBFD] p-5 h-fit text-[13px] space-y-3">
                <p className="font-semibold text-[#0A2540]">Transfer details</p>
                <div className="flex justify-between border-b border-[#E3E8EE] pb-2">
                  <span className="text-[#697386]">Available balance</span>
                  <span className="font-semibold text-[#0A2540] tabular-nums">${fmtUsd(account.balance)}</span>
                </div>
                <div className="flex justify-between border-b border-[#E3E8EE] pb-2">
                  <span className="text-[#697386]">Transfer fee</span>
                  <span className="font-medium text-[#0A2540]">$0.00</span>
                </div>
                <div className="flex justify-between pb-1">
                  <span className="text-[#697386]">Estimated arrival</span>
                  <span className="font-medium text-emerald-700">Instant</span>
                </div>
                <p className="text-[12px] text-[#697386] leading-relaxed pt-1">
                  Verify the recipient&apos;s account number and name before sending. Completed USD transfers cannot be reversed.
                </p>
              </div>
            </div>
          )}

          {/* DEPOSITS TAB */}
          {tab === "deposits" && (
            <div className="max-w-lg rounded-lg border border-[#E3E8EE] p-6 space-y-5">
              <div>
                <h2 className="text-[16px] font-semibold">Deposit USD funds</h2>
                <p className="text-[13px] text-[#697386] mt-0.5">Add USD funds directly to your checking account ({account.iban}).</p>
              </div>
              <form onSubmit={handleDeposit} className="space-y-4">
                <div>
                  <label className="block text-[13px] font-medium text-[#425466] mb-1.5">Amount (USD)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={depositAmt}
                    onChange={(e) => { setDepositAmt(e.target.value); setDepositIdemKey(""); }}
                    className={`${inputCls} tabular-nums`}
                  />
                </div>
                <div>
                  <label className="block text-[13px] font-medium text-[#425466] mb-1.5">Description (optional)</label>
                  <input
                    type="text"
                    value={depositNote}
                    onChange={(e) => { setDepositNote(e.target.value); setDepositIdemKey(""); }}
                    className={inputCls}
                  />
                </div>
                <button type="submit" disabled={busy || isClosed} className={btnPrimary}>
                  {busy ? "Processing..." : "Deposit USD"}
                </button>
              </form>
            </div>
          )}

          {/* TRANSACTIONS TAB */}
          {tab === "transactions" && (
            <section className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="inline-flex rounded-md border border-[#E3E8EE] bg-[#FAFBFD] p-0.5 text-[13px]">
                  {(["ALL", "CREDIT", "DEBIT"] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setTxFilter(f)}
                      className={`px-3 py-1 rounded font-medium ${txFilter === f ? "bg-white text-[#0A2540] shadow-xs" : "text-[#697386] hover:text-[#0A2540]"}`}
                    >
                      {f === "ALL" ? "All" : f === "CREDIT" ? "Credits" : "Debits"}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  value={txQuery}
                  onChange={(e) => setTxQuery(e.target.value)}
                  placeholder="Filter by reference, IBAN, or note"
                  className="h-9 w-72 rounded-md border border-[#CBD5E1] px-3 text-[13px] outline-none focus:border-[#635BFF]"
                />
              </div>

              <div className="overflow-x-auto border border-[#E3E8EE] rounded-lg">
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead>
                    <tr className="border-b border-[#E3E8EE] bg-[#FAFBFD] text-[11px] uppercase tracking-wider text-[#697386]">
                      <th className="py-2.5 px-4 font-semibold">Amount</th>
                      <th className="py-2.5 px-4 font-semibold">Type</th>
                      <th className="py-2.5 px-4 font-semibold">Description</th>
                      <th className="py-2.5 px-4 font-semibold">Counterparty</th>
                      <th className="py-2.5 px-4 font-semibold">Reference</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Balance</th>
                      <th className="py-2.5 px-4 font-semibold text-right">Date</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E3E8EE]">
                    {filteredTx.map((tx) => (
                      <tr key={`${tx.tx_ref}-${tx.type}-${tx.balance_after}`} className="hover:bg-[#FAFBFD]">
                        <td className="py-3 px-4 font-semibold tabular-nums">
                          {tx.type === "CREDIT" ? "+" : "-"}${fmtUsd(tx.amount)}
                        </td>
                        <td className="py-3 px-4">
                          <span className={`inline-flex px-2 py-0.5 rounded text-[11px] font-medium ${tx.type === "CREDIT" ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-[#425466]"}`}>
                            {tx.type === "CREDIT" ? "Credit" : "Debit"}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-[#425466]">{tx.description || "-"}</td>
                        <td className="py-3 px-4 font-mono text-[12px] text-[#697386]">{tx.counterparty_iban || "-"}</td>
                        <td className="py-3 px-4 font-mono text-[12px] text-[#697386]">{tx.tx_ref}</td>
                        <td className="py-3 px-4 text-right font-medium tabular-nums">${fmtUsd(tx.balance_after)}</td>
                        <td className="py-3 px-4 text-right text-[#697386] whitespace-nowrap">{fmtDate(tx.created_at)}</td>
                      </tr>
                    ))}
                    {filteredTx.length === 0 && (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-[#697386]">No matching transactions found.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* SETTINGS TAB */}
          {tab === "settings" && (
            <div className="max-w-xl space-y-6">
              <div className="rounded-lg border border-[#E3E8EE] p-6 space-y-4">
                <div>
                  <h2 className="text-[15px] font-semibold">Change password</h2>
                  <p className="text-[13px] text-[#697386]">Security policy enforces a 60-minute cooldown between password changes.</p>
                </div>
                <form onSubmit={handleChangePass} className="space-y-3">
                  <div>
                    <label className="block text-[13px] font-medium text-[#425466] mb-1">Current password</label>
                    <input type="password" required value={curPass} onChange={(e) => setCurPass(e.target.value)} className={inputCls} autoComplete="current-password" />
                  </div>
                  <div>
                    <label className="block text-[13px] font-medium text-[#425466] mb-1">New password (min 8 chars)</label>
                    <input type="password" required minLength={8} value={nextPass} onChange={(e) => setNextPass(e.target.value)} className={inputCls} autoComplete="new-password" />
                  </div>
                  <button type="submit" disabled={busy} className={btnPrimary}>Update password</button>
                </form>
              </div>

              <div className="rounded-lg border border-rose-200 p-6 space-y-4">
                <div>
                  <h2 className="text-[15px] font-semibold text-rose-700">Close checking account</h2>
                  <p className="text-[13px] text-[#697386]">
                    Account balance must be settled to <span className="font-semibold text-[#0A2540]">$0.00</span> before permanent closure.
                  </p>
                </div>
                <form onSubmit={handleCloseAccount} className="space-y-3">
                  <div>
                    <label className="block text-[13px] font-medium text-[#425466] mb-1">Confirm password</label>
                    <input type="password" required value={closePass} onChange={(e) => setClosePass(e.target.value)} className={inputCls} autoComplete="current-password" />
                  </div>
                  <div>
                    <label className="block text-[13px] font-medium text-[#425466] mb-1">Reason (optional)</label>
                    <input type="text" value={closeReason} onChange={(e) => setCloseReason(e.target.value)} className={inputCls} />
                  </div>
                  <button type="submit" disabled={busy || isClosed} className="h-10 px-4 rounded-md bg-rose-600 text-white text-[14px] font-medium hover:bg-rose-700 disabled:opacity-50">
                    {isClosed ? "Account already closed" : "Close account permanently"}
                  </button>
                </form>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
