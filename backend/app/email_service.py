import os
import smtplib
from email.message import EmailMessage
import boto3
from botocore.exceptions import BotoCoreError, ClientError
from dotenv import load_dotenv

load_dotenv()


def _build_message(to_email: str, full_name: str, otp_code: str, purpose: str, expires_minutes: int) -> tuple[str, str, str]:
    subject = f"[369 US Core Banking] {purpose} Code (Expires in {expires_minutes} Minutes)"
    plain_body = (
        f"Hello {full_name or 'Customer'},\n\n"
        f"Your 369 US Core Banking {purpose.lower()} verification code is:\n\n"
        f"    {otp_code}\n\n"
        f"Security Notice:\n"
        f"- This code expires in {expires_minutes} minutes and can only be used once.\n"
        f"- Any previously issued verification code has been invalidated immediately.\n"
        f"- Never share this code with anyone. If you did not request this, secure your account.\n\n"
        f"— 369 US Core Banking Security Team\n"
    )
    html_body = f"""
    <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;border:1px solid #e2e8f0;border-radius:10px;padding:24px;color:#0f172a;">
      <h2 style="margin-top:0;color:#065f46;">369 US Core Banking</h2>
      <p>Hello <strong>{full_name or 'Customer'}</strong>,</p>
      <p>Use the one-time security code below to complete your <strong>{purpose}</strong>:</p>
      <div style="background:#f1f5f9;border-radius:8px;padding:16px;text-align:center;font-size:28px;font-weight:bold;letter-spacing:6px;color:#0f172a;margin:20px 0;">
        {otp_code}
      </div>
      <ul style="font-size:13px;color:#475569;padding-left:18px;">
        <li>This code expires in <strong>{expires_minutes} minutes</strong> and is single-use.</li>
        <li>Any previous verification code is now <strong>expired and invalid</strong>.</li>
        <li>If you did not request this, ignore this email and check your account activity.</li>
      </ul>
      <p style="font-size:12px;color:#94a3b8;margin-top:24px;">369 US Core Banking — Automated Security Notification</p>
    </div>
    """
    return subject, plain_body, html_body


def send_otp_email(to_email: str, full_name: str, otp_code: str, purpose: str, expires_minutes: int = 5) -> bool:
    subject, plain_body, html_body = _build_message(to_email, full_name, otp_code, purpose, expires_minutes)

    ses_region = os.getenv("AWS_REGION", "us-east-2").strip() or "us-east-2"
    ses_sender = os.getenv("SES_SENDER_EMAIL", os.getenv("SMTP_FROM", "noreply@369aiventures.com")).strip()

    try:
        ses = boto3.client("sesv2", region_name=ses_region)
        resp = ses.send_email(
            FromEmailAddress=ses_sender,
            Destination={"ToAddresses": [to_email]},
            Content={
                "Simple": {
                    "Subject": {"Data": subject, "Charset": "UTF-8"},
                    "Body": {
                        "Text": {"Data": plain_body, "Charset": "UTF-8"},
                        "Html": {"Data": html_body, "Charset": "UTF-8"},
                    },
                }
            },
        )
        print(f"[SES SENT] To: {to_email} | MessageId: {resp.get('MessageId')}")
        return True
    except (ClientError, BotoCoreError, Exception) as ses_err:
        print(f"[SES ERROR] {ses_err}")

    smtp_host = os.getenv("SMTP_HOST", "").strip()
    smtp_port = int(os.getenv("SMTP_PORT", "465").strip() or "465")
    smtp_user = os.getenv("SMTP_USER", "").strip()
    smtp_pass = os.getenv("SMTP_PASS", "").strip()
    smtp_from = os.getenv("SMTP_FROM", ses_sender).strip()

    if smtp_host and smtp_user and smtp_pass:
        try:
            msg = EmailMessage()
            msg["Subject"] = subject
            msg["From"] = smtp_from
            msg["To"] = to_email
            msg.set_content(plain_body)
            msg.add_alternative(html_body, subtype="html")

            if smtp_port == 465:
                with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=15) as server:
                    server.login(smtp_user, smtp_pass)
                    server.send_message(msg)
            else:
                with smtplib.SMTP(smtp_host, smtp_port, timeout=15) as server:
                    server.starttls()
                    server.login(smtp_user, smtp_pass)
                    server.send_message(msg)
            print(f"[SMTP SENT] Host: {smtp_host} | To: {to_email}")
            return True
        except Exception as smtp_err:
            print(f"[SMTP ERROR] Host: {smtp_host} | {smtp_err}")

    print("=" * 64)
    print("[EMAIL LOCAL PREVIEW — SES & SMTP NOT CONFIGURED]")
    print(f"To: {to_email} | Subject: {subject}")
    print(plain_body.strip())
    print("=" * 64)
    return False
