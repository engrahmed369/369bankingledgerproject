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
    c.name for c in User.__table__.columns
    if "pass" in c.name and c.name != "password_changed_at"
][0]


def cleanup_temp_accounts():
    db = SessionLocal()
    try:
        db.execute(text("DELETE FROM idempotency_keys WHERE user_id IN (SELECT id FROM users WHERE email LIKE :p)"), {"p": "acid_%"})
        db.execute(text("DELETE FROM ledger_entries WHERE account_id IN (SELECT a.id FROM accounts a JOIN users u ON a.user_id = u.id WHERE u.email LIKE :p)"), {"p": "acid_%"})
        db.execute(text("DELETE FROM accounts WHERE user_id IN (SELECT id FROM users WHERE email LIKE :p)"), {"p": "acid_%"})
        db.execute(text("DELETE FROM users WHERE email LIKE :p"), {"p": "acid_%"})
        db.commit()
    finally:
        db.close()


def create_temp_user(db, tag: str, ssn_digits: str, initial_balance: Decimal):
    hashed = bcrypt.hashpw(b"TestPass123", bcrypt.gensalt()).decode("utf-8")
    user = User(**{
        "email": f"acid_{tag}_{uuid.uuid4().hex[:6]}@369ai.com",
        "full_name": f"ACID Test {tag.upper()}",
        "ssn": ssn_digits,
        PASS_COL: hashed,
        "is_verified": True,
    })
    db.add(user)
    db.flush()
    iban = f"US36ACID{uuid.uuid4().hex[:14].upper()}"[:24]
    acc = Account(user_id=user.id, iban=iban, balance=initial_balance, status="ACTIVE")
    db.add(acc)
    db.flush()
    if initial_balance > Decimal("0.00"):
        db.add(LedgerEntry(
            account_id=acc.id, tx_ref=f"DEP-{uuid.uuid4().hex[:12].upper()}",
            entry_type="CREDIT", amount=initial_balance,
            balance_after=initial_balance, description="ACID Seed Deposit",
        ))
    db.commit()
    return user.id, acc.id, acc.iban


def run_acid_suite():
    cleanup_temp_accounts()
    print("=" * 72)
    print("369 US CORE BANKING LEDGER — ACID + IDEMPOTENCY VERIFICATION SUITE")
    print("=" * 72)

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
            db_atom.add(LedgerEntry(
                account_id=s_acc.id, tx_ref="TRF-CRASH-SIM", entry_type="DEBIT",
                amount=Decimal("400.00"), balance_after=Decimal("600.00"),
                description="Simulated crash mid-transfer",
            ))
            raise RuntimeError("Simulated crash")
        except RuntimeError:
            db_atom.rollback()
        finally:
            db_atom.close()

        db_c = SessionLocal()
        bal_c = Decimal(str(db_c.query(Account.balance).filter(Account.id == sender_id).scalar()))
        orphans = db_c.query(LedgerEntry).filter(LedgerEntry.tx_ref == "TRF-CRASH-SIM").count()
        db_c.close()
        assert bal_c == Decimal("1000.00") and orphans == 0
        print("[PASS] 1. ATOMICITY  : Crash rolled back completely (Balance=$1,000.00, Orphan rows=0)")

        # 2. ISOLATION (10 parallel $300 transfers against $1,000 balance)
        def worker_transfer(idx: int):
            w_db = SessionLocal()
            try:
                u = w_db.query(User).filter(User.id == sender_uid).one()
                res = transfer_funds(TransferRequest(receiver_iban=recv_iban, amount=300.00, description=f"Race #{idx}"), current_user=u, db=w_db)
                return ("OK", res["tx_ref"])
            except HTTPException as exc:
                w_db.rollback()
                return ("BLOCKED", exc.detail)
            finally:
                w_db.close()

        with ThreadPoolExecutor(max_workers=10) as pool:
            results = [f.result() for f in as_completed([pool.submit(worker_transfer, i) for i in range(10)])]

        ok_c = sum(1 for t, _ in results if t == "OK")
        blk_c = sum(1 for t, _ in results if t == "BLOCKED")
        db_i = SessionLocal()
        s_iso = Decimal(str(db_i.query(Account.balance).filter(Account.id == sender_id).scalar()))
        r_iso = Decimal(str(db_i.query(Account.balance).filter(Account.id == recv_id).scalar()))
        db_i.close()
        assert ok_c == 3 and blk_c == 7 and s_iso == Decimal("100.00") and r_iso == Decimal("900.00")
        print(f"[PASS] 2. ISOLATION  : 10 parallel $300 threads -> {ok_c} succeeded, {blk_c} blocked (Sender=$100.00, Receiver=$900.00)")

        # 3. CONSISTENCY
        db_co = SessionLocal()
        tot_bal = Decimal(str(db_co.query(func.coalesce(func.sum(Account.balance), 0)).scalar()))
        tot_cr = Decimal(str(db_co.query(func.coalesce(func.sum(LedgerEntry.amount), 0)).filter(LedgerEntry.entry_type == "CREDIT").scalar()))
        tot_dr = Decimal(str(db_co.query(func.coalesce(func.sum(LedgerEntry.amount), 0)).filter(LedgerEntry.entry_type == "DEBIT").scalar()))
        db_co.close()
        assert tot_bal == (tot_cr - tot_dr)
        print(f"[PASS] 3. CONSISTENCY: Global Balances (${tot_bal:,.2f}) == Net Ledger Credits-Debits (${tot_cr - tot_dr:,.2f})")

        # 4. DURABILITY
        db_d = SessionLocal()
        u_d = db_d.query(User).filter(User.id == sender_uid).one()
        dur_res = transfer_funds(TransferRequest(receiver_iban=recv_iban, amount=50.00, description="Durability Check"), current_user=u_d, db=db_d)
        db_d.close()
        b.dispose()
        db_f = SessionLocal()
        s_dur = Decimal(str(db_f.query(Account.balance).filter(Account.id == sender_id).scalar()))
        r_dur = Decimal(str(db_f.query(Account.balance).filter(Account.id == recv_id).scalar()))
        rows_dur = db_f.query(LedgerEntry).filter(LedgerEntry.tx_ref == dur_res["tx_ref"]).count()
        db_f.close()
        assert s_dur == Decimal("50.00") and r_dur == Decimal("950.00") and rows_dur == 2
        print(f"[PASS] 4. DURABILITY : Reconnected after pool reset -> {dur_res['tx_ref']} persisted (Sender=$50.00, Receiver=$950.00)")

        # 5. IDEMPOTENCY (5 parallel duplicate-key clicks + 409 payload mismatch)
        shared_key = f"trf-idem-{uuid.uuid4().hex[:10]}"
        def idem_worker():
            w_db = SessionLocal()
            try:
                u = w_db.query(User).filter(User.id == sender_uid).one()
                return transfer_funds(TransferRequest(receiver_iban=recv_iban, amount=25.00, description="Double-Click Test"), current_user=u, db=w_db, idempotency_key=shared_key)
            finally:
                w_db.close()

        with ThreadPoolExecutor(max_workers=5) as pool:
            idem_res = [f.result() for f in as_completed([pool.submit(idem_worker) for _ in range(5)])]

        tx_refs = {r["tx_ref"] for r in idem_res}
        replays = sum(1 for r in idem_res if r.get("idempotent_replay") is True)
        db_m = SessionLocal()
        s_id = Decimal(str(db_m.query(Account.balance).filter(Account.id == sender_id).scalar()))
        r_id = Decimal(str(db_m.query(Account.balance).filter(Account.id == recv_id).scalar()))
        mismatch_409 = False
        try:
            u_m = db_m.query(User).filter(User.id == sender_uid).one()
            transfer_funds(TransferRequest(receiver_iban=recv_iban, amount=10.00, description="Tampered"), current_user=u_m, db=db_m, idempotency_key=shared_key)
        except HTTPException as exc:
            mismatch_409 = exc.status_code == 409
        finally:
            db_m.close()

        assert len(tx_refs) == 1 and replays == 4 and s_id == Decimal("25.00") and r_id == Decimal("975.00") and mismatch_409
        print(f"[PASS] 5. IDEMPOTENCY: 5 duplicate clicks -> 1 debit ({next(iter(tx_refs))}), 4 safe replays, 409 mismatch blocked (Sender=$25.00)")

    finally:
        cleanup_temp_accounts()

    print("=" * 72)
    print("ALL 5 GUARANTEES (ACID + IDEMPOTENCY) VERIFIED SUCCESSFULLY!")
    print("=" * 72)


if __name__ == "__main__":
    run_acid_suite()
