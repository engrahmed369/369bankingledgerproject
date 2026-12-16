const API_URL = (process.env.NEXT_PUBLIC_API_URL || "/api").replace(/\/$/, "");

export class ApiError extends Error {
  status: number;
  retryAfter?: number;
  constructor(message: string, status: number, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export interface LedgerTransaction {
  tx_ref: string;
  type: "CREDIT" | "DEBIT";
  amount: string;
  balance_after: string;
  counterparty_iban: string | null;
  description: string | null;
  created_at: string;
}

export interface AccountSummary {
  full_name: string;
  ssn: string;
  email: string;
  iban: string;
  status: string;
  currency: string;
  balance: string;
  transactions: LedgerTransaction[];
}

export interface AuthActionResponse {
  message: string;
  email?: string;
  email_sent?: boolean;
  cooldown_seconds?: number;
  otp_expires_in_seconds?: number;
}

export interface LoginResponse {
  access_token: string;
  token_type: string;
  iban: string | null;
}

export interface AccountLookupResponse {
  account_title: string;
  masked_ssn: string;
  iban: string;
  is_self: boolean;
}

export interface MoneyResponse {
  message: string;
  tx_ref: string;
  type: string;
  amount: string;
  receiver_iban?: string;
  balance_after: string;
  created_at: string;
  idempotent_replay?: boolean;
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  token?: string,
  extraHeaders?: Record<string, string>
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(extraHeaders || {}),
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const method = (options.method || "GET").toUpperCase();
  const canRetryOnNetworkError =
    method === "GET" ||
    path.startsWith("/auth/") ||
    Boolean(extraHeaders && extraHeaders["Idempotency-Key"]);

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { ...options, headers });
  } catch (firstErr) {
    if (!canRetryOnNetworkError) {
      throw new ApiError("Network connection interrupted. Please try again.", 0);
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
    try {
      res = await fetch(`${API_URL}${path}`, { ...options, headers });
    } catch {
      throw new ApiError(
        firstErr instanceof Error && firstErr.message !== "Failed to fetch"
          ? firstErr.message
          : "Network connection interrupted. Please try again.",
        0
      );
    }
  }
  const retryHeader = res.headers.get("Retry-After");
  const retryAfter = retryHeader ? Number(retryHeader) : undefined;

  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }

  if (!res.ok) {
    const detail = data.detail;
    const msg =
      typeof detail === "string"
        ? detail
        : Array.isArray(detail) && detail[0]?.msg
        ? String(detail[0].msg)
        : "Request failed";
    throw new ApiError(msg, res.status, Number.isFinite(retryAfter) ? retryAfter : undefined);
  }
  return data as T;
}

export const signupUser = (email: string, password: string, full_name: string, ssn: string) =>
  apiRequest<AuthActionResponse>("/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email, password, full_name, ssn }),
  });

export const verifyUserOtp = (email: string, otp_code: string) =>
  apiRequest<{ message: string; iban: string }>("/auth/verify-otp", {
    method: "POST",
    body: JSON.stringify({ email, otp_code }),
  });

export const loginUser = (email: string, password: string) =>
  apiRequest<LoginResponse>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });

export const requestPasswordReset = (email: string) =>
  apiRequest<AuthActionResponse>("/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email }),
  });

export const confirmPasswordReset = (email: string, otp_code: string, new_password: string) =>
  apiRequest<{ message: string }>("/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ email, otp_code, new_password }),
  });

export const changeAccountPassword = (token: string, current_password: string, new_password: string) =>
  apiRequest<{ message: string }>(
    "/auth/change-password",
    { method: "POST", body: JSON.stringify({ current_password, new_password }) },
    token
  );

export const closeBankAccount = (token: string, password: string, reason?: string) =>
  apiRequest<{ message: string; iban: string; closed_at: string }>(
    "/account/close",
    { method: "POST", body: JSON.stringify({ password, reason: reason || null }) },
    token
  );

export const fetchMyAccount = (token: string) =>
  apiRequest<AccountSummary>("/account/me", { method: "GET" }, token);

export const lookupAccountByNumber = (token: string, accountNumber: string) =>
  apiRequest<AccountLookupResponse>(
    `/account/lookup/${encodeURIComponent(accountNumber.trim().toUpperCase())}`,
    { method: "GET" },
    token
  );

export const depositMoney = (token: string, amount: number, description?: string, idempotencyKey?: string) =>
  apiRequest<MoneyResponse>(
    "/account/deposit",
    { method: "POST", body: JSON.stringify({ amount, description: description || null }) },
    token,
    idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined
  );

export const transferMoney = (
  token: string,
  receiver_iban: string,
  amount: number,
  description?: string,
  idempotencyKey?: string
) =>
  apiRequest<MoneyResponse>(
    "/account/transfer",
    {
      method: "POST",
      body: JSON.stringify({
        receiver_iban: receiver_iban.trim().toUpperCase(),
        amount,
        description: description || null,
      }),
    },
    token,
    idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined
  );
