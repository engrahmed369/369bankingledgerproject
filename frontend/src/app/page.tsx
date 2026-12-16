"use client";

import React, { useCallback, useEffect, useState } from "react";
import AuthPortal from "../components/AuthPortal";
import StripeDashboard from "../components/StripeDashboard";
import { AccountSummary, fetchMyAccount } from "../lib/api";

const TOKEN_KEY = "b369_access_token";

export default function BankingAppPage() {
  const [token, setToken] = useState<string>("");
  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [booting, setBooting] = useState<boolean>(true);

  const loadAccount = useCallback(async (jwt: string) => {
    try {
      const data = await fetchMyAccount(jwt);
      setAccount(data);
    } catch {
      localStorage.removeItem(TOKEN_KEY);
      setToken("");
      setAccount(null);
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    const saved = localStorage.getItem(TOKEN_KEY);
    if (saved) {
      setToken(saved);
      loadAccount(saved);
    } else {
      setBooting(false);
    }
  }, [loadAccount]);

  async function handleAuthenticated(jwt: string) {
    localStorage.setItem(TOKEN_KEY, jwt);
    setToken(jwt);
    setBooting(true);
    await loadAccount(jwt);
  }

  function handleLogout() {
    localStorage.removeItem(TOKEN_KEY);
    setToken("");
    setAccount(null);
  }

  if (booting) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white text-[14px] text-[#697386]">
        Loading 369 Banking...
      </div>
    );
  }

  if (!token || !account) {
    return <AuthPortal onAuthenticated={handleAuthenticated} />;
  }

  return (
    <StripeDashboard
      token={token}
      account={account}
      onRefresh={() => loadAccount(token)}
      onLogout={handleLogout}
    />
  );
}
