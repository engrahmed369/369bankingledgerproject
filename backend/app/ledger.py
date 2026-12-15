import uuid
from decimal import Decimal, ROUND_HALF_UP
from typing import Optional
from fastapi import HTTPException, status
from sqlalchemy.orm import Session
from app.models import Account, LedgerEntry


def validate_amount(amount: Decimal) -> Decimal:
    clean_amount = Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    if clean_amount <= Decimal("0.00"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Amount must be greater than 0.00",
        )
    return clean_amount


def deposit_funds(
    db: Session,
    user_id: int,
    amount: Decimal,
    description: Optional[str] = None,
) -> LedgerEntry:
    clean_amount = validate_amount(amount)

    try:
        account = (
            db.query(Account)
            .filter(Account.user_id == user_id)
            .with_for_update()
            .first()
        )
        if not account:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Bank account not found",
            )

        new_balance = account.balance + clean_amount
        account.balance = new_balance

        tx_ref = f"DEP-{uuid.uuid4().hex[:12].upper()}"
        entry = LedgerEntry(
            account_id=account.id,
            tx_ref=tx_ref,
            entry_type="CREDIT",
            amount=clean_amount,
            balance_after=new_balance,
            counterparty_iban=None,
            description=description or "Cash Deposit",
        )

        db.add(entry)
        db.commit()
        db.refresh(entry)
        return entry

    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Deposit failed due to a server error",
        )


def transfer_funds(
    db: Session,
    sender_user_id: int,
    receiver_iban: str,
    amount: Decimal,
    description: Optional[str] = None,
) -> LedgerEntry:
    clean_amount = validate_amount(amount)
    target_iban = receiver_iban.strip().upper()

    try:
        sender_lookup = db.query(Account).filter(Account.user_id == sender_user_id).first()
        if not sender_lookup:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Sender account not found",
            )

        receiver_lookup = db.query(Account).filter(Account.iban == target_iban).first()
        if not receiver_lookup:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Receiver IBAN not found",
            )

        if sender_lookup.id == receiver_lookup.id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cannot transfer money to your own account",
            )

        first_id, second_id = sorted([sender_lookup.id, receiver_lookup.id])
        locked_accounts = (
            db.query(Account)
            .filter(Account.id.in_([first_id, second_id]))
            .order_by(Account.id.asc())
            .with_for_update()
            .all()
        )

        account_map = {acc.id: acc for acc in locked_accounts}
        sender_acc = account_map[sender_lookup.id]
        receiver_acc = account_map[receiver_lookup.id]

        if sender_acc.balance < clean_amount:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Insufficient balance",
            )

        sender_new_balance = sender_acc.balance - clean_amount
        receiver_new_balance = receiver_acc.balance + clean_amount

        sender_acc.balance = sender_new_balance
        receiver_acc.balance = receiver_new_balance

        tx_ref = f"TRF-{uuid.uuid4().hex[:12].upper()}"

        debit_entry = LedgerEntry(
            account_id=sender_acc.id,
            tx_ref=tx_ref,
            entry_type="DEBIT",
            amount=clean_amount,
            balance_after=sender_new_balance,
            counterparty_iban=receiver_acc.iban,
            description=description or f"Transfer to {receiver_acc.iban}",
        )

        credit_entry = LedgerEntry(
            account_id=receiver_acc.id,
            tx_ref=tx_ref,
            entry_type="CREDIT",
            amount=clean_amount,
            balance_after=receiver_new_balance,
            counterparty_iban=sender_acc.iban,
            description=description or f"Transfer from {sender_acc.iban}",
        )

        db.add(debit_entry)
        db.add(credit_entry)
        db.commit()
        db.refresh(debit_entry)
        return debit_entry

    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Transfer failed due to a server error",
        )


def get_account_statement(
    db: Session,
    user_id: int,
    limit: int = 50,
) -> tuple[Account, list[LedgerEntry]]:
    account = db.query(Account).filter(Account.user_id == user_id).first()
    if not account:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Bank account not found",
        )

    entries = (
        db.query(LedgerEntry)
        .filter(LedgerEntry.account_id == account.id)
        .order_by(LedgerEntry.id.desc())
        .limit(limit)
        .all()
    )
    return account, entries