import os, re, secrets, uuid, bcrypt
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Optional
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, EmailStr
from sqlalchemy.orm import Session
from app.email_service import send_otp_email
from app.models import Account, User

OTP_TTL_MINUTES = 5
OTP_COOLDOWN_SECONDS = 60
OTP_MAX_BURST = 3
OTP_LOCKOUT_MINUTES = 15
PASS_CHANGE_COOLDOWN_MINUTES = 60

PASS_COL = [c.name for c in User.__table__.columns if "pass" in c.name and c.name != "password_changed_at"][0]
_IP_COOLDOWN: dict[str, datetime] = {}


class HardSignupReq(BaseModel):
    email: EmailStr
    password: str
    full_name: str
    ssn: str


class HardVerifyReq(BaseModel):
    email: EmailStr
    otp_code: Optional[str] = None
    otp: Optional[str] = None


class HardForgotReq(BaseModel):
    email: EmailStr


class HardResetReq(BaseModel):
    email: EmailStr
    otp_code: Optional[str] = None
    otp: Optional[str] = None
    new_password: str


def _get_client_ip(request: Request) -> str:
    cf_ip = (request.headers.get("cf-connecting-ip") or "").strip()
    if cf_ip:
        return cf_ip
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _enforce_otp_throttle(user: User, client_ip: str, now: datetime):
    blocked_until = _as_utc(user.otp_blocked_until)
    if blocked_until and blocked_until > now:
        rem = int((blocked_until - now).total_seconds()) + 1
        raise HTTPException(
            status_code=429,
            detail=f"Too many verification code requests. Locked for {rem}s.",
            headers={"Retry-After": str(rem)},
        )

    last_sent = _as_utc(user.otp_last_sent_at)
    if last_sent and (now - last_sent).total_seconds() < OTP_COOLDOWN_SECONDS:
        rem = int(OTP_COOLDOWN_SECONDS - (now - last_sent).total_seconds()) + 1
        raise HTTPException(
            status_code=429,
            detail=f"Please wait {rem}s before requesting another code.",
            headers={"Retry-After": str(rem)},
        )

    ip_until = _IP_COOLDOWN.get(client_ip)
    if ip_until and ip_until > now:
        rem = int((ip_until - now).total_seconds()) + 1
        raise HTTPException(
            status_code=429,
            detail=f"Too many requests from this device. Wait {rem}s.",
            headers={"Retry-After": str(rem)},
        )

    # Reset 15-min burst counter if window passed
    if not last_sent or (now - last_sent) > timedelta(minutes=OTP_LOCKOUT_MINUTES):
        user.otp_request_count = 0

    user.otp_request_count = (user.otp_request_count or 0) + 1
    if user.otp_request_count > OTP_MAX_BURST:
        user.otp_blocked_until = now + timedelta(minutes=OTP_LOCKOUT_MINUTES)
        rem = OTP_LOCKOUT_MINUTES * 60
        raise HTTPException(
            status_code=429,
            detail=f"Maximum OTP requests reached. Locked for {rem}s.",
            headers={"Retry-After": str(rem)},
        )

    _IP_COOLDOWN[client_ip] = now + timedelta(seconds=15)


def _issue_fresh_otp(user: User, now: datetime) -> str:
    # Overwrites previous otp_code so any older code expires immediately
    code = f"{secrets.randbelow(1_000_000):06d}"
    user.otp_code = code
    user.otp_expires_at = now + timedelta(minutes=OTP_TTL_MINUTES)
    user.otp_last_sent_at = now
    return code


def install_hardened_auth(app: FastAPI, get_db):
    replace_paths = {"/auth/signup", "/auth/verify-otp", "/auth/forgot-password", "/auth/reset-password", "/auth/resend-otp"}
    app.router.routes = [r for r in app.router.routes if getattr(r, "path", None) not in replace_paths]

    @app.post("/auth/signup", status_code=201)
    def hardened_signup(payload: HardSignupReq, request: Request, response: Response, db: Session = Depends(get_db)):
        now = datetime.now(timezone.utc)
        email = payload.email.strip().lower()
        clean_ssn = re.sub(r"\D", "", payload.ssn or "")
        if len(clean_ssn) != 9:
            raise HTTPException(status_code=400, detail="Valid 9-digit US SSN / TIN is required")
        if len(payload.password) < 8:
            raise HTTPException(status_code=400, detail="Password must be at least 8 characters")

        existing = db.query(User).filter(User.email == email).first()
        if existing and existing.is_verified:
            raise HTTPException(status_code=400, detail="An account with this email already exists")

        client_ip = _get_client_ip(request)
        if existing:
            _enforce_otp_throttle(existing, client_ip, now)
            user = existing
            user.full_name = payload.full_name.strip()
            user.ssn = clean_ssn
            setattr(user, PASS_COL, bcrypt.hashpw(payload.password.encode(), bcrypt.gensalt()).decode())
        else:
            if db.query(User).filter(User.ssn == clean_ssn).first():
                raise HTTPException(status_code=400, detail="SSN / TIN is already registered")
            user = User(**{
                "email": email,
                "full_name": payload.full_name.strip(),
                "ssn": clean_ssn,
                PASS_COL: bcrypt.hashpw(payload.password.encode(), bcrypt.gensalt()).decode(),
                "is_verified": False,
                "otp_request_count": 1,
            })
            db.add(user)
            db.flush()

        code = _issue_fresh_otp(user, now)
        db.commit()
        sent = send_otp_email(email, user.full_name, code, "Account Verification", OTP_TTL_MINUTES)
        response.headers["Retry-After"] = str(OTP_COOLDOWN_SECONDS)
        return {
            "message": f"Verification code sent to {email}. Previous codes invalidated. Expires in {OTP_TTL_MINUTES} minutes.",
            "email": email,
            "email_sent": sent,
            "cooldown_seconds": OTP_COOLDOWN_SECONDS,
            "otp_expires_in_seconds": OTP_TTL_MINUTES * 60,
        }

    @app.post("/auth/verify-otp")
    def hardened_verify_otp(payload: HardVerifyReq, db: Session = Depends(get_db)):
        now = datetime.now(timezone.utc)
        code = (payload.otp_code or payload.otp or "").strip()
        user = db.query(User).filter(User.email == payload.email.strip().lower()).first()
        if not user:
            raise HTTPException(status_code=404, detail="Account not found")

        exp = _as_utc(user.otp_expires_at)
        if not user.otp_code or not exp or now > exp:
            user.otp_code = None
            user.otp_expires_at = None
            db.commit()
            raise HTTPException(status_code=400, detail="Verification code has expired. Please request a new code.")
        if user.otp_code != code:
            raise HTTPException(status_code=400, detail="Invalid verification code")

        user.is_verified = True
        user.otp_code = None
        user.otp_expires_at = None
        user.otp_request_count = 0
        user.otp_blocked_until = None

        acc = db.query(Account).filter(Account.user_id == user.id).first()
        if not acc:
            iban = f"US36BNK{user.id:07d}{uuid.uuid4().int % 10**10:010d}"[:24]
            acc = Account(user_id=user.id, iban=iban, balance=Decimal("0.00"), status="ACTIVE")
            db.add(acc)
        db.commit()
        return {"message": "Email verified and US Checking Account activated.", "iban": acc.iban}

    @app.post("/auth/forgot-password")
    def hardened_forgot_password(payload: HardForgotReq, request: Request, response: Response, db: Session = Depends(get_db)):
        now = datetime.now(timezone.utc)
        email = payload.email.strip().lower()
        client_ip = _get_client_ip(request)
        user = db.query(User).filter(User.email == email).first()

        if not user:
            # Do not reveal account existence, still apply client cooldown
            response.headers["Retry-After"] = str(OTP_COOLDOWN_SECONDS)
            return {
                "message": "If an account exists for this email, a new reset code has been sent (valid 5 min).",
                "cooldown_seconds": OTP_COOLDOWN_SECONDS,
            }

        try:
            _enforce_otp_throttle(user, client_ip, now)
        except HTTPException:
            db.commit()
            raise

        code = _issue_fresh_otp(user, now)
        db.commit()
        sent = send_otp_email(email, user.full_name, code, "Password Reset", OTP_TTL_MINUTES)
        response.headers["Retry-After"] = str(OTP_COOLDOWN_SECONDS)
        return {
            "message": f"New password reset code sent to {email}. Previous codes expired immediately.",
            "email_sent": sent,
            "cooldown_seconds": OTP_COOLDOWN_SECONDS,
            "otp_expires_in_seconds": OTP_TTL_MINUTES * 60,
        }

    @app.post("/auth/reset-password")
    def hardened_reset_password(payload: HardResetReq, db: Session = Depends(get_db)):
        now = datetime.now(timezone.utc)
        code = (payload.otp_code or payload.otp or "").strip()
        if len(payload.new_password) < 8:
            raise HTTPException(status_code=400, detail="New password must be at least 8 characters")

        user = db.query(User).filter(User.email == payload.email.strip().lower()).first()
        if not user:
            raise HTTPException(status_code=404, detail="Account not found")

        changed_at = _as_utc(getattr(user, "password_changed_at", None))
        if changed_at and (now - changed_at) < timedelta(minutes=PASS_CHANGE_COOLDOWN_MINUTES):
            rem_min = int((timedelta(minutes=PASS_CHANGE_COOLDOWN_MINUTES) - (now - changed_at)).total_seconds() // 60) + 1
            raise HTTPException(status_code=429, detail=f"Password was changed recently. Try again in {rem_min} min.")

        exp = _as_utc(user.otp_expires_at)
        if not user.otp_code or not exp or now > exp:
            user.otp_code = None
            user.otp_expires_at = None
            db.commit()
            raise HTTPException(status_code=400, detail="Reset code has expired. Request a new code.")
        if user.otp_code != code:
            raise HTTPException(status_code=400, detail="Invalid reset code")

        setattr(user, PASS_COL, bcrypt.hashpw(payload.new_password.encode(), bcrypt.gensalt()).decode())
        user.otp_code = None
        user.otp_expires_at = None
        user.otp_request_count = 0
        user.otp_blocked_until = None
        user.failed_login_attempts = 0
        user.locked_until = None
        user.password_changed_at = now
        db.commit()
        return {"message": "Password updated successfully. You may now sign in."}
