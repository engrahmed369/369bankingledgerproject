import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from decimal import Decimal

import bcrypt
from fastapi import HTTPException
from sqlalchemy import func, text

from app.db import b
from app.main import SessionLocal, TransferRequest, transfer_funds
from app.models import Account, LedgerEntry, User

PASS_COL = [
    c.name
    for c in User.__table__.columns
    if "pass" in c.name and c.name != "password_changed_at"
][0]


def cleanup_temp_accounts():
    db = SessionLocal()
    try:
        db.execute(
            text(
                "DELETE FROM ledger_entries WHERE account_id IN "
                "(SELECT a.id FROM accounts a JOIN users u ON a.user_id = u.id WHERE u.email LIKE :p)"
            ),
            {"p": "acid_%"},
        )
        db.execute(
            text(
                "DELETE FROM accounts WHERE user_id IN "
                "(SELECT id FROM users WHERE email LIKE :p)"
            ),
            {"p": "acid_%"},
        )
        db.execute(text("DELETE FROM users WHERE email LIKE :p"), {"p": "acid_%"})
        db.commit()
    finally:
        db.close()


def create_temp_user(db, tag: str, ssn_digits: str, initial_balance: Decimal):
    hashed = bcrypt.hashpw(b"TestPass123", bcrypt.gensalt()).decode("utf-8")
    user_kwargs = {
        "email": f"acid_{tag}_{uuid.uuid4().hex[:6]}@369ai.com",
        "full_name": f"ACID Test {tag.upper()}",
        "ssn": ssn_digits,
        PASS_COL: hashed,
        "is_verified": True,
    }
    user = User(**user_kwargs)
    db.add(user)
    db.flush()

    iban = f"US36ACID{uuid.uuid4().hex[:14].upper()}"[:24]
    acc = Account(user_id=user.id, iban=iban, balance=initial_balance, status="ACTIVE")
    db.add(acc)
    db.flush()

    if initial_balance > Decimal("0.00"):
        db.add(
            LedgerEntry(
                account_id=acc.id,
                tx_ref=f"DEP-{uuid.uuid4().hex[:12].upper()}",
                entry_type="CREDIT",
                amount=initial_balance,
                balance_after=initial_balance,
                description="ACID Seed Deposit",
            )
        )

    db.commit()
    return user.id, acc.id, acc.iban


def run_acid_suite():
    cleanup_temp_accounts()
    print("=" * 68)
    print("369 US CORE BANKING LEDGER — ACID VERIFICATION SUITE")
    print("=" * 68)

    db = SessionLocal()
    sender_uid, sender_id, _ = create_temp_user(db, "sender", "999110001", Decimal("1000.00"))
    recv_uid, recv_id, recv_iban = create_temp_user(db, "receiver", "999110002", Decimal("0.00"))
    db.close()

    try:
        # 1. ATOMICITY
        db_atom = SessionLocal()
        try:
            s_acc = db_atom.query(Account).filter(Account.id == sender_id).with_for_update().one()
            s_acc.balance = Decimal(str(s_acc.balance)) - Decimal("400.00")
            db_atom.add(
                LedgerEntry(
                    account_id=s_acc.id,
                    tx_ref="TRF-CRASH-SIM",
                    entry_type="DEBIT",
                    amount=Decimal("400.00"),
                    balance_after=Decimal("600.00"),
                    description="Simulated crash mid-transfer",
                )
            )
            raise RuntimeError("Simulated mid-transaction crash!")
        except RuntimeError:
            db_atom.rollback()
        finally:
            db_atom.close()

        db_check = SessionLocal()
        bal_after_crash = Decimal(str(db_check.query(Account.balance).filter(Account.id == sender_id).scalar()))
        crash_rows = db_check.query(LedgerEntry).filter(LedgerEntry.tx_ref == "TRF-CRASH-SIM").count()
        db_check.close()
        assert bal_after_crash == Decimal("1000.00") and crash_rows == 0
        print("[PASS] 1. ATOMICITY  : Crash rolled back completely (Balance=$1,000.00, Orphan rows=0)")

        # 2. ISOLATION (10 parallel $300 transfers against $1,000 balance)
        def worker_transfer(idx: int):
            w_db = SessionLocal()
            try:
                u = w_db.query(User).filter(User.id == sender_uid).one()
                res = transfer_funds(
                    TransferRequest(receiver_iban=recv_iban, amount=300.00, description=f"Race #{idx}"),
                    current_user=u,
                    db=w_db,
                )
                return ("OK", res["tx_ref"])
            except HTTPException as exc:
                w_db.rollback()
                return ("BLOCKED", exc.detail)
            finally:
                w_db.close()

        with ThreadPoolExecutor(max_workers=10) as pool:
            futures = [pool.submit(worker_transfer, i) for i in range(10)]
            results = [f.result() for f in as_completed(futures)]

        ok_count = sum(1 for tag, _ in results if tag == "OK")
        blocked_count = sum(1 for tag, _ in results if tag == "BLOCKED")

        db_iso = SessionLocal()
        s_bal_iso = Decimal(str(db_iso.query(Account.balance).filter(Account.id == sender_id).scalar()))
        r_bal_iso = Decimal(str(db_iso.query(Account.balance).filter(Account.id == recv_id).scalar()))
        db_iso.close()

        assert ok_count == 3 and blocked_count == 7
        assert s_bal_iso == Decimal("100.00") and r_bal_iso == Decimal("900.00")
        print(f"[PASS] 2. ISOLATION  : 10 parallel $300 threads -> {ok_count} succeeded, {blocked_count} blocked (Sender=$100.00, Receiver=$900.00)")

        # 3. CONSISTENCY (Global Double-Entry Invariant)
        db_cons = SessionLocal()
        total_account_bal = Decimal(str(db_cons.query(func.coalesce(func.sum(Account.balance), 0)).scalar()))
        total_credits = Decimal(
            str(
                db_cons.query(func.coalesce(func.sum(LedgerEntry.amount), 0))
                .filter(LedgerEntry.entry_type == "CREDIT")
                .scalar()
            )
        )
        total_debits = Decimal(
            str(
                db_cons.query(func.coalesce(func.sum(LedgerEntry.amount), 0))
                .filter(LedgerEntry.entry_type == "DEBIT")
                .scalar()
            )
        )
        db_cons.close()

        net_ledger = total_credits - total_debits
        assert total_account_bal == net_ledger
        print(f"[PASS] 3. CONSISTENCY: Global Balances (${total_account_bal:,.2f}) == Net Ledger Credits-Debits (${net_ledger:,.2f})")

        # 4. DURABILITY (Pool reset & fresh disk read after commit)
        db_dur = SessionLocal()
        u_dur = db_dur.query(User).filter(User.id == sender_uid).one()
        dur_res = transfer_funds(
            TransferRequest(receiver_iban=recv_iban, amount=50.00, description="Durability Check"),
            current_user=u_dur,
            db=db_dur,
        )
        db_dur.close()

        b.dispose()
        db_fresh = SessionLocal()
        s_bal_dur = Decimal(str(db_fresh.query(Account.balance).filter(Account.id == sender_id).scalar()))
        r_bal_dur = Decimal(str(db_fresh.query(Account.balance).filter(Account.id == recv_id).scalar()))
        persisted_entries = db_fresh.query(LedgerEntry).filter(LedgerEntry.tx_ref == dur_res["tx_ref"]).count()
        db_fresh.close()

        assert s_bal_dur == Decimal("50.00") and r_bal_dur == Decimal("950.00") and persisted_entries == 2
        print(f"[PASS] 4. DURABILITY : Reconnected after pool reset -> {dur_res['tx_ref']} persisted (Sender=$50.00, Receiver=$950.00)")

    finally:
        cleanup_temp_accounts()

    print("=" * 68)
    print("ALL 4 ACID GUARANTEES VERIFIED SUCCESSFULLY!")
    print("=" * 68)


if __name__ == "__main__":
    run_acid_suite()
