const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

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

export interface SignupResponse {
  message: string;
  email: string;
  dev_otp_code: string;
}

export interface VerifyOtpResponse {
  message: string;
  iban: string;
  balance: string;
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

export interface DepositResponse {
  message: string;
  tx_ref: string;
  type: string;
  amount: string;
  balance_after: string;
  created_at: string;
  idempotent_replay?: boolean;
}

export interface TransferResponse {
  message: string;
  tx_ref: string;
  type: string;
  amount: string;
  receiver_iban: string;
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

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers,
  });

  const data = await response.json();

  if (!response.ok) {
    const errorMessage =
      typeof data.detail === "string"
        ? data.detail
        : Array.isArray(data.detail)
        ? data.detail[0]?.msg || "Validation failed"
        : "Something went wrong";
    throw new Error(errorMessage);
  }

  return data as T;
}

export function signupUser(
  email: string,
  password: string,
  full_name: string,
  ssn: string
) {
  return apiRequest<SignupResponse>("/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email, password, full_name, ssn }),
  });
}

export function verifyUserOtp(email: string, otp_code: string) {
  return apiRequest<VerifyOtpResponse>("/auth/verify-otp", {
    method: "POST",
    body: JSON.stringify({ email, otp_code }),
  });
}

export function loginUser(email: string, password: string) {
  return apiRequest<LoginResponse>("/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
}

export function requestPasswordReset(email: string, ssn: string) {
  return apiRequest<SignupResponse>("/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email, ssn }),
  });
}

export function confirmPasswordReset(
  email: string,
  otp_code: string,
  new_password: string
) {
  return apiRequest<{ message: string }>("/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ email, otp_code, new_password }),
  });
}

export function changeAccountPassword(
  token: string,
  current_password: string,
  new_password: string
) {
  return apiRequest<{ message: string }>(
    "/auth/change-password",
    {
      method: "POST",
      body: JSON.stringify({ current_password, new_password }),
    },
    token
  );
}

export function closeBankAccount(
  token: string,
  password: string,
  reason?: string
) {
  return apiRequest<{ message: string; iban: string; closed_at: string }>(
    "/account/close",
    {
      method: "POST",
      body: JSON.stringify({ password, reason: reason || null }),
    },
    token
  );
}

export function fetchMyAccount(token: string) {
  return apiRequest<AccountSummary>("/account/me", { method: "GET" }, token);
}

export function lookupAccountByNumber(token: string, accountNumber: string) {
  return apiRequest<AccountLookupResponse>(
    `/account/lookup/${encodeURIComponent(accountNumber.trim().toUpperCase())}`,
    { method: "GET" },
    token
  );
}

export function depositMoney(token: string, amount: number, description?: string, idempotencyKey?: string) {
  return apiRequest<DepositResponse>(
    "/account/deposit",
    { method: "POST", body: JSON.stringify({ amount, description: description || null }) },
    token,
    idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined
  );
}

export function transferMoney(token: string, receiver_iban: string, amount: number, description?: string, idempotencyKey?: string) {
  return apiRequest<TransferResponse>(
    "/account/transfer",
    { method: "POST", body: JSON.stringify({ receiver_iban: receiver_iban.trim().toUpperCase(), amount, description: description || null }) },
    token,
    idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined
  );
}
