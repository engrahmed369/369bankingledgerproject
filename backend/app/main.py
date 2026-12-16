import hashlib
import json
import os
import random
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Optional

import bcrypt
import jwt
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.db import b
from app.models import Account, IdempotencyKey, LedgerEntry, User, cd

load_dotenv()

SECRET_KEY = os.getenv("JWT_SECRET") or os.getenv("SECRET_KEY") or "369-banking-ledger-secret-key"
ALGORITHM = "HS256"

LOCKOUT_MINUTES = 15
OTP_RESEND_COOLDOWN_SECONDS = 60
OTP_EXPIRY_MINUTES = 10
PASSWORD_CHANGE_COOLDOWN_MINUTES = 60

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=b)
security = HTTPBearer()

app = FastAPI(title="369 US Core Banking Ledger API", version="4.0.0")

import time
from collections import defaultdict
from threading import Lock
from fastapi.responses import JSONResponse

_IP_HITS: dict[str, list[float]] = defaultdict(list)
_IP_BANNED_UNTIL: dict[str, float] = {}
_RATE_LOCK = Lock()
IP_WINDOW_SECONDS = 60
IP_MAX_AUTH_REQUESTS = 5
IP_BAN_SECONDS = 60


def _get_client_ip(request) -> str:
    cf_ip = (request.headers.get("cf-connecting-ip") or "").strip()
    if cf_ip:
        return cf_ip
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


@app.middleware("http")
async def zero_db_rate_shield(request, call_next):
    if request.method == "OPTIONS":
        return await call_next(request)

    path = request.url.path
    if path.startswith("/auth/"):
        client_ip = _get_client_ip(request)
        now_ts = time.time()

        with _RATE_LOCK:
            banned_until = _IP_BANNED_UNTIL.get(client_ip, 0.0)
            if banned_until > now_ts:
                wait_s = max(1, int(banned_until - now_ts))
                return JSONResponse(
                    status_code=429,
                    content={"detail": f"IP rate limit active (blocked before DB). Retry after {wait_s} seconds ({wait_s}s)."},
                    headers={"Retry-After": str(wait_s)},
                )
            elif client_ip in _IP_BANNED_UNTIL:
                del _IP_BANNED_UNTIL[client_ip]

            recent = [t for t in _IP_HITS[client_ip] if now_ts - t < IP_WINDOW_SECONDS]
            recent.append(now_ts)
            _IP_HITS[client_ip] = recent

            if len(recent) > IP_MAX_AUTH_REQUESTS:
                _IP_BANNED_UNTIL[client_ip] = now_ts + IP_BAN_SECONDS
                _IP_HITS.pop(client_ip, None)
                return JSONResponse(
                    status_code=429,
                    content={"detail": f"Too many requests from this IP. Shield active — retry after {IP_BAN_SECONDS} seconds ({IP_BAN_SECONDS}s)."},
                    headers={"Retry-After": str(IP_BAN_SECONDS)},
                )

    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000", "https://ledger.369aiventures.com"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
def on_startup():
    cd()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def normalize_ssn(raw_ssn: str) -> str:
    digits = "".join(ch for ch in raw_ssn if ch.isdigit())
    if len(digits) != 9:
        raise HTTPException(status_code=400, detail="SSN / TIN must be exactly 9 digits (XXX-XX-XXXX)")
    return digits


def enforce_not_locked(user: User, now: datetime):
    if user.locked_until and user.locked_until > now:
        wait_secs = int((user.locked_until - now).total_seconds())
        wait_mins = max(1, (wait_secs + 59) // 60)
        raise HTTPException(
            status_code=429,
            detail=f"Security cooldown active. Retry after {wait_mins} minute(s) ({wait_secs}s).",
        )


def enforce_password_cooldown(user: User, now: datetime):
    if user.password_changed_at:
        elapsed = (now - user.password_changed_at).total_seconds()
        limit = PASSWORD_CHANGE_COOLDOWN_MINUTES * 60
        if elapsed < limit:
            rem_secs = int(limit - elapsed)
            rem_mins = max(1, (rem_secs + 59) // 60)
            raise HTTPException(
                status_code=429,
                detail=f"Password was changed recently. Retry after {rem_mins} minute(s).",
            )


def register_failed_attempt(user: User, db: Session, now: datetime, reason: str):
    user.failed_attempts = (user.failed_attempts or 0) + 1
    if user.failed_attempts >= 3:
        user.locked_until = now + timedelta(minutes=LOCKOUT_MINUTES)
        user.failed_attempts = 0
        db.commit()
        raise HTTPException(
            status_code=429,
            detail=f"Too many failed attempts. Account locked — retry after {LOCKOUT_MINUTES} minutes.",
        )
    db.commit()
    remaining = 3 - user.failed_attempts
    raise HTTPException(
        status_code=401,
        detail=f"{reason} ({remaining} attempt(s) left before {LOCKOUT_MINUTES}-min lock).",
    )
def get_current_user(credentials: HTTPAuthorizationCredentials = Depends(security),
    db: Session = Depends(get_db),
) -> User:
    token = credentials.credentials
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        sub = payload.get("sub")
        if sub is None:
            raise HTTPException(status_code=401, detail="Invalid authentication token")
        user = db.query(User).filter(User.id == int(sub)).first()
        if not user or not user.is_verified:
            raise HTTPException(status_code=401, detail="User not found or unverified")
        if user.is_closed:
            raise HTTPException(status_code=403, detail="This bank account has been permanently closed.")
        return user
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired token")


class SignupRequest(BaseModel):
    email: EmailStr
    password: str = Field(..., min_length=8)
    full_name: str = Field(..., min_length=2, max_length=120)
    ssn: str = Field(..., min_length=9, max_length=11)


class VerifyOtpRequest(BaseModel):
    email: EmailStr
    otp_code: str = Field(..., min_length=6, max_length=6)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str


class ForgotPasswordRequest(BaseModel):
    email: EmailStr
    ssn: str = Field(..., min_length=9, max_length=11)


class ResetPasswordRequest(BaseModel):
    email: EmailStr
    otp_code: str = Field(..., min_length=6, max_length=6)
    new_password: str = Field(..., min_length=8)


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str = Field(..., min_length=8)


class CloseAccountRequest(BaseModel):
    password: str
    reason: Optional[str] = None


class DepositRequest(BaseModel):
    amount: float = Field(..., gt=0)
    description: Optional[str] = None


class TransferRequest(BaseModel):
    receiver_iban: str = Field(..., min_length=10, max_length=34)
    amount: float = Field(..., gt=0)
    description: Optional[str] = None


@app.get("/")
def health_check():
    return {"status": "ok", "service": "369 US Core Banking Ledger API", "currency": "USD"}


@app.post("/auth/signup", status_code=status.HTTP_201_CREATED)
def signup(payload: SignupRequest, db: Session = Depends(get_db)):
    clean_email = payload.email.lower().strip()
    clean_ssn = normalize_ssn(payload.ssn)
    now = datetime.now(timezone.utc)

    if db.query(User).filter(User.email == clean_email).first():
        raise HTTPException(status_code=400, detail="Email already registered")
    if db.query(User).filter(User.ssn == clean_ssn).first():
        raise HTTPException(status_code=400, detail="This 9-digit SSN / TIN is already registered")

    hashed = bcrypt.hashpw(payload.password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")
    otp = f"{random.randint(100000, 999999)}"

    user = User(
        email=clean_email,
        full_name=payload.full_name.strip(),
        ssn=clean_ssn,
        password_hash=hashed,
        otp_code=otp,
        otp_sent_at=now,
        otp_request_count=1,
        is_verified=False,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    return {
        "message": "Account created. Please verify OTP.",
        "email": user.email,
        "dev_otp_code": otp,
    }


@app.post("/auth/verify-otp")
def verify_otp(payload: VerifyOtpRequest, db: Session = Depends(get_db)):
    now = datetime.now(timezone.utc)
    user = db.query(User).filter(User.email == payload.email.lower().strip()).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    enforce_not_locked(user, now)

    if user.is_verified:
        account = db.query(Account).filter(Account.user_id == user.id).first()
        return {
            "message": "Already verified",
            "iban": account.iban if account else "",
            "balance": f"{account.balance:.2f}" if account else "0.00",
        }
    if user.otp_code != payload.otp_code.strip():
        register_failed_attempt(user, db, now, "Invalid 6-digit security code")

    user.is_verified = True
    user.otp_code = None
    user.otp_sent_at = None
    user.otp_request_count = 0
    user.failed_attempts = 0
    user.locked_until = None

    account = db.query(Account).filter(Account.user_id == user.id).first()
    if not account:
        rand_part = "".join(str(random.randint(0, 9)) for _ in range(11))
        iban = f"US36BNK{user.id:06d}{rand_part}"[:24]
        account = Account(user_id=user.id, iban=iban, balance=Decimal("0.00"), status="ACTIVE")
        db.add(account)

    db.commit()
    db.refresh(account)

    return {
        "message": "Account verified and US Account # activated",
        "iban": account.iban,
        "balance": f"{account.balance:.2f}",
    }


@app.post("/auth/login")
def login(payload: LoginRequest, db: Session = Depends(get_db)):
    now = datetime.now(timezone.utc)
    user = db.query(User).filter(User.email == payload.email.lower().strip()).first()
    if not user:
        raise HTTPException(status_code=401, detail="Invalid email or password")

    enforce_not_locked(user, now)

    if user.is_closed:
        raise HTTPException(status_code=403, detail="This account has been settled and permanently closed.")

    if not bcrypt.checkpw(payload.password.encode("utf-8"), user.password_hash.encode("utf-8")):
        register_failed_attempt(user, db, now, "Invalid email or password")

    if not user.is_verified:
        raise HTTPException(status_code=403, detail="Please verify your 6-digit OTP first")

    user.failed_attempts = 0
    user.locked_until = None
    db.commit()

    account = db.query(Account).filter(Account.user_id == user.id).first()
    exp = now + timedelta(hours=24)
    token = jwt.encode({"sub": str(user.id), "email": user.email, "exp": exp}, SECRET_KEY, algorithm=ALGORITHM)

    return {
        "access_token": token,
        "token_type": "bearer",
        "iban": account.iban if account else None,
    }


@app.post("/auth/forgot-password")
def forgot_password(payload: ForgotPasswordRequest, db: Session = Depends(get_db)):
    now = datetime.now(timezone.utc)
    clean_email = payload.email.lower().strip()
    clean_ssn = normalize_ssn(payload.ssn)

    user = db.query(User).filter(User.email == clean_email).first()
    if not user:
        raise HTTPException(status_code=404, detail="No account found with this email")

    if user.is_closed:
        raise HTTPException(status_code=403, detail="Closed accounts cannot reset passwords.")

    enforce_not_locked(user, now)
    enforce_password_cooldown(user, now)

    if user.otp_sent_at:
        since_last = (now - user.otp_sent_at).total_seconds()
        if since_last < OTP_RESEND_COOLDOWN_SECONDS:
            wait_s = int(OTP_RESEND_COOLDOWN_SECONDS - since_last)
            raise HTTPException(
                status_code=429,
                detail=f"Reset code already sent. Retry after {wait_s} seconds.",
            )

    if (user.ssn or "") != clean_ssn:
        register_failed_attempt(user, db, now, "Email and 9-digit SSN do not match")

    if (user.otp_request_count or 0) >= 3:
        user.locked_until = now + timedelta(minutes=LOCKOUT_MINUTES)
        user.otp_request_count = 0
        db.commit()
        raise HTTPException(
            status_code=429,
            detail=f"Maximum reset code retries reached. Retry after {LOCKOUT_MINUTES} minutes.",
        )

    otp = f"{random.randint(100000, 999999)}"
    user.otp_code = otp
    user.otp_sent_at = now
    user.otp_request_count = (user.otp_request_count or 0) + 1
    user.failed_attempts = 0
    db.commit()

    return {
        "message": f"Reset code sent (valid for {OTP_EXPIRY_MINUTES} mins).",
        "email": user.email,
        "dev_otp_code": otp,
    }


@app.post("/auth/reset-password")
def reset_password(payload: ResetPasswordRequest, db: Session = Depends(get_db)):
    now = datetime.now(timezone.utc)
    user = db.query(User).filter(User.email == payload.email.lower().strip()).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    if user.is_closed:
        raise HTTPException(status_code=403, detail="Closed accounts cannot reset passwords.")

    enforce_not_locked(user, now)
    enforce_password_cooldown(user, now)

    if not user.otp_code or not user.otp_sent_at:
        raise HTTPException(status_code=400, detail="Request a password reset code first.")

    if (now - user.otp_sent_at).total_seconds() > OTP_EXPIRY_MINUTES * 60:
        user.otp_code = None
        db.commit()
        raise HTTPException(status_code=400, detail="Reset code expired. Request a new code.")

    if user.otp_code != payload.otp_code.strip():
        register_failed_attempt(user, db, now, "Invalid 6-digit reset code")

    if bcrypt.checkpw(payload.new_password.encode("utf-8"), user.password_hash.encode("utf-8")):
        raise HTTPException(status_code=400, detail="New password must be different from old password.")

    user.password_hash = bcrypt.hashpw(payload.new_password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")
    user.password_changed_at = now
    user.otp_code = None
    user.otp_sent_at = None
    user.otp_request_count = 0
    user.failed_attempts = 0
    user.locked_until = None
    user.is_verified = True
    db.commit()

    return {
        "message": f"Password reset successful. Next password change allowed after {PASSWORD_CHANGE_COOLDOWN_MINUTES} minutes."
    }


@app.post("/auth/change-password")
def change_password(
    payload: ChangePasswordRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    now = datetime.now(timezone.utc)
    enforce_not_locked(current_user, now)
    enforce_password_cooldown(current_user, now)

    if not bcrypt.checkpw(payload.current_password.encode("utf-8"), current_user.password_hash.encode("utf-8")):
        register_failed_attempt(current_user, db, now, "Current password is incorrect")

    if payload.current_password == payload.new_password:
        raise HTTPException(status_code=400, detail="New password must be different from current password.")

    current_user.password_hash = bcrypt.hashpw(payload.new_password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")
    current_user.password_changed_at = now
    current_user.failed_attempts = 0
    db.commit()

    return {
        "message": f"Password updated successfully. Cooldown active for {PASSWORD_CHANGE_COOLDOWN_MINUTES} minutes."
    }


@app.post("/account/close")
def close_account(
    payload: CloseAccountRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    now = datetime.now(timezone.utc)
    enforce_not_locked(current_user, now)

    if not bcrypt.checkpw(payload.password.encode("utf-8"), current_user.password_hash.encode("utf-8")):
        register_failed_attempt(current_user, db, now, "Password verification failed for account closure")

    account = (
        db.query(Account)
        .filter(Account.user_id == current_user.id)
        .with_for_update()
        .first()
    )
    if not account:
        raise HTTPException(status_code=404, detail="Bank account not found")

    bal = Decimal(str(account.balance))
    if bal != Decimal("0.00"):
        raise HTTPException(
            status_code=400,
            detail=f"Full settlement required before closure. Current balance is USD ${bal:,.2f}. Transfer all funds to $0.00 first.",
        )

    account.status = "CLOSED"
    current_user.is_closed = True
    current_user.closed_at = now
    current_user.failed_attempts = 0
    db.commit()

    return {
        "message": "Full settlement ($0.00) verified. Account permanently closed and ledger archived.",
        "iban": account.iban,
        "closed_at": now.isoformat(),
    }


@app.get("/account/me")
def get_my_account(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    account = db.query(Account).filter(Account.user_id == current_user.id).first()
    if not account:
        raise HTTPException(status_code=404, detail="Bank account not found")

    entries = (
        db.query(LedgerEntry)
        .filter(LedgerEntry.account_id == account.id)
        .order_by(LedgerEntry.id.desc())
        .all()
    )

    return {
        "full_name": current_user.full_name or current_user.email.split("@")[0].title(),
        "ssn": current_user.ssn or "",
        "email": current_user.email,
        "iban": account.iban,
        "status": account.status,
        "currency": "USD",
        "balance": f"{Decimal(str(account.balance)):.2f}",
        "transactions": [
            {
                "tx_ref": e.tx_ref,
                "type": e.entry_type,
                "amount": f"{Decimal(str(e.amount)):.2f}",
                "balance_after": f"{Decimal(str(e.balance_after)):.2f}",
                "counterparty_iban": e.counterparty_iban,
                "description": e.description,
                "created_at": e.created_at.isoformat() if e.created_at else "",
            }
            for e in entries
        ],
    }


@app.get("/account/lookup/{account_number}")
def lookup_account_holder(
    account_number: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    clean_iban = account_number.strip().upper()
    account = db.query(Account).filter(Account.iban == clean_iban).first()
    if not account:
        raise HTTPException(status_code=404, detail="Account # (IBAN) not found")
    if account.status == "CLOSED":
        raise HTTPException(status_code=400, detail="This recipient Account # is CLOSED and cannot receive funds.")

    owner = db.query(User).filter(User.id == account.user_id).first()
    if not owner or owner.is_closed:
        raise HTTPException(status_code=400, detail="Recipient account holder is inactive or closed.")

    title = owner.full_name or owner.email.split("@")[0].replace(".", " ").title()
    masked_ssn = f"***-**-{owner.ssn[-4:]}" if owner.ssn and len(owner.ssn) == 9 else "Verified"

    return {
        "account_title": title,
        "masked_ssn": masked_ssn,
        "iban": account.iban,
        "is_self": owner.id == current_user.id,
    }


def compute_request_hash(payload_dict: dict) -> str:
    return hashlib.sha256(json.dumps(payload_dict, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def clean_idempotency_key(raw_key: Optional[str]) -> Optional[str]:
    if not isinstance(raw_key, str) or not raw_key.strip():
        return None
    val = raw_key.strip()
    if len(val) > 128:
        raise HTTPException(status_code=400, detail="Idempotency-Key max 128 chars")
    return val


def claim_idempotency_key(db: Session, user_id: int, endpoint: str, idem_key: Optional[str], req_hash: str):
    if not idem_key:
        return None, None
    row = IdempotencyKey(user_id=user_id, endpoint=endpoint, idempotency_key=idem_key, request_hash=req_hash)
    try:
        with db.begin_nested():
            db.add(row)
            db.flush()
        return row, None
    except IntegrityError:
        existing = (
            db.query(IdempotencyKey)
            .filter(
                IdempotencyKey.user_id == user_id,
                IdempotencyKey.endpoint == endpoint,
                IdempotencyKey.idempotency_key == idem_key,
            )
            .first()
        )
        if not existing:
            raise HTTPException(status_code=409, detail="Duplicate request conflict — retry.")
        if existing.request_hash != req_hash:
            raise HTTPException(status_code=409, detail="Idempotency-Key already used with different amount/recipient.")
        if not existing.response_body:
            raise HTTPException(status_code=409, detail="Request with this Idempotency-Key is still processing.")
        cached = json.loads(existing.response_body)
        cached["idempotent_replay"] = True
        return None, cached


@app.post("/account/deposit")
def deposit_funds(
    payload: DepositRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    idempotency_key: Optional[str] = Header(default=None, alias="Idempotency-Key"),
):
    amt = Decimal(str(payload.amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    if amt <= Decimal("0.00"):
        raise HTTPException(status_code=400, detail="Amount must be greater than zero")

    idem_key = clean_idempotency_key(idempotency_key)
    req_hash = compute_request_hash({"amount": f"{amt:.2f}", "description": payload.description or ""})
    idem_row, replay = claim_idempotency_key(db, current_user.id, "/account/deposit", idem_key, req_hash)
    if replay is not None:
        return replay

    try:
        account = db.query(Account).filter(Account.user_id == current_user.id).populate_existing().with_for_update().first()
        if not account or account.status == "CLOSED":
            raise HTTPException(status_code=400, detail="Active bank account not found")
        new_balance = Decimal(str(account.balance)) + amt
        account.balance = new_balance
        tx_ref = f"DEP-{uuid.uuid4().hex[:12].upper()}"
        now = datetime.now(timezone.utc)
        db.add(LedgerEntry(account_id=account.id, tx_ref=tx_ref, entry_type="CREDIT", amount=amt, balance_after=new_balance, counterparty_iban=None, description=payload.description or "ACH / Cash Deposit", created_at=now))
        result = {"message": "USD Deposit successful", "tx_ref": tx_ref, "type": "CREDIT", "amount": f"{amt:.2f}", "balance_after": f"{new_balance:.2f}", "created_at": now.isoformat(), "idempotent_replay": False}
        if idem_row is not None:
            idem_row.response_status = 200
            idem_row.response_body = json.dumps(result)
        db.commit()
        return result
    except HTTPException:
        db.rollback()
        raise


@app.post("/account/transfer")
def transfer_funds(
    payload: TransferRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    idempotency_key: Optional[str] = Header(default=None, alias="Idempotency-Key"),
):
    amt = Decimal(str(payload.amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    if amt <= Decimal("0.00"):
        raise HTTPException(status_code=400, detail="Amount must be greater than zero")

    resolved_receiver_iban = payload.receiver_iban.strip().upper()
    idem_key = clean_idempotency_key(idempotency_key)
    req_hash = compute_request_hash({"receiver_iban": resolved_receiver_iban, "amount": f"{amt:.2f}", "description": payload.description or ""})
    idem_row, replay = claim_idempotency_key(db, current_user.id, "/account/transfer", idem_key, req_hash)
    if replay is not None:
        return replay

    try:
        sender_lookup = db.query(Account.id, Account.status).filter(Account.user_id == current_user.id).first()
        receiver_lookup = db.query(Account.id, Account.status).filter(Account.iban == resolved_receiver_iban).first()
        if not sender_lookup or sender_lookup.status == "CLOSED":
            raise HTTPException(status_code=400, detail="Sender account is inactive or closed")
        if not receiver_lookup:
            raise HTTPException(status_code=404, detail="Receiver Account # (IBAN) not found")
        if receiver_lookup.status == "CLOSED":
            raise HTTPException(status_code=400, detail="Receiver Account # is CLOSED")
        if sender_lookup.id == receiver_lookup.id:
            raise HTTPException(status_code=400, detail="Cannot transfer to your own Account #")

        locked = db.query(Account).filter(Account.id.in_([sender_lookup.id, receiver_lookup.id])).order_by(Account.id.asc()).populate_existing().with_for_update().all()
        acc_map = {a.id: a for a in locked}
        sender_acc, receiver_acc = acc_map[sender_lookup.id], acc_map[receiver_lookup.id]
        sender_bal, receiver_bal = Decimal(str(sender_acc.balance)), Decimal(str(receiver_acc.balance))
        if sender_bal < amt:
            raise HTTPException(status_code=400, detail="Insufficient USD balance")

        new_sender_bal, new_receiver_bal = sender_bal - amt, receiver_bal + amt
        sender_acc.balance, receiver_acc.balance = new_sender_bal, new_receiver_bal
        tx_ref = f"TRF-{uuid.uuid4().hex[:12].upper()}"
        now = datetime.now(timezone.utc)
        note = payload.description or f"Wire Transfer to {receiver_acc.iban}"
        db.add_all([
            LedgerEntry(account_id=sender_acc.id, tx_ref=tx_ref, entry_type="DEBIT", amount=amt, balance_after=new_sender_bal, counterparty_iban=receiver_acc.iban, description=note, created_at=now),
            LedgerEntry(account_id=receiver_acc.id, tx_ref=tx_ref, entry_type="CREDIT", amount=amt, balance_after=new_receiver_bal, counterparty_iban=sender_acc.iban, description=note, created_at=now),
        ])
        result = {"message": "USD Transfer completed successfully", "tx_ref": tx_ref, "type": "DEBIT", "amount": f"{amt:.2f}", "receiver_iban": receiver_acc.iban, "balance_after": f"{new_sender_bal:.2f}", "created_at": now.isoformat(), "idempotent_replay": False}
        if idem_row is not None:
            idem_row.response_status = 200
            idem_row.response_body = json.dumps(result)
        db.commit()
        return result
    except HTTPException:
        db.rollback()
        raise

from app.auth_hardening import install_hardened_auth
install_hardened_auth(app, get_db)
