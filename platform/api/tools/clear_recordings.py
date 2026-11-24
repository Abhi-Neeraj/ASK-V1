"""Delete every recording, transcript and summary from the live database (an operator tool, run by hand).

    python tools/clear_recordings.py            shows what is there, then asks you to type DELETE
    python tools/clear_recordings.py --dry-run  only shows what is there

It removes recordings together with their transcripts, summaries, processing jobs and the compressed audio
copy kept in the database (the database deletes those with the recording). It does NOT touch accounts,
companies, lockets, pairings or settings. It cannot be undone: there is no grace period and no trash.

The database address is read from the ASK_DATABASE_URL environment variable, or else from
`platform/api/.env.local` (the DATABASE_URL_UNPOOLED line the database provider gave). It is never printed.
One line is written to the audit log per company. Audio files on the web server's own disk are not reached
from here; that disk is wiped each time the server restarts or is deployed.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

API_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(API_DIR))


def database_url() -> str:
    url = os.environ.get("ASK_DATABASE_URL", "").strip()
    if not url:
        env_file = API_DIR / ".env.local"
        if env_file.is_file():
            values = {}
            for line in env_file.read_text(encoding="utf-8").splitlines():
                if "=" in line and not line.lstrip().startswith("#"):
                    key, value = line.split("=", 1)
                    values[key.strip()] = value.strip().strip('"')
            url = values.get("DATABASE_URL_UNPOOLED") or values.get("DATABASE_URL", "")
    if not url:
        sys.exit("No database address: set ASK_DATABASE_URL, or put DATABASE_URL_UNPOOLED in .env.local.")
    for plain, driver in (
        ("postgresql://", "postgresql+psycopg://"),
        ("postgres://", "postgresql+psycopg://"),
    ):
        if url.startswith(plain):
            return driver + url[len(plain) :]
    return url


def main() -> int:
    parser = argparse.ArgumentParser(description="Delete every recording and transcript from the database.")
    parser.add_argument("--dry-run", action="store_true", help="only show what is there; delete nothing")
    args = parser.parse_args()

    from sqlalchemy import delete, func, select

    from app.db import make_engine, make_session_factory
    from app.models import Company, Recording
    from app.services.audit import record_audit

    engine = make_engine(database_url())
    try:
        # Look first, then let go of the database while you decide: the database hangs up on a connection
        # that sits idle inside a transaction, so the delete below starts a new one after you have typed.
        with make_session_factory(engine)() as db:
            rows = db.execute(
                select(
                    Company.id,
                    Company.name,
                    func.count(Recording.id),
                    func.coalesce(func.sum(Recording.duration_ms), 0),
                )
                .join(Recording, Recording.company_id == Company.id, isouter=True)
                .group_by(Company.id, Company.name)
                .order_by(Company.name)
            ).all()
        total = sum(int(count) for _, _, count, _ in rows)
        for _, name, count, milliseconds in rows:
            minutes = round(float(milliseconds) / 60000, 1)
            print(f"  {name}: {int(count)} recording part(s), {minutes} minutes of audio")
        print(f"Total: {total} recording part(s) (every deleted one too).")
        if args.dry_run or total == 0:
            print("Nothing was deleted." if total else "There is nothing to delete.")
            return 0
        print("\nThis deletes ALL of them with their transcripts and summaries. It cannot be undone.")
        if input("To go ahead type DELETE and press Enter: ").strip() != "DELETE":
            print("Cancelled. Nothing was deleted.")
            return 1
        with make_session_factory(engine)() as db:
            for company_id, name, count, _ in rows:
                if int(count) == 0:
                    continue
                db.execute(delete(Recording).where(Recording.company_id == company_id))
                record_audit(
                    db,
                    action="recording.purged_by_operator",
                    company_id=company_id,
                    object_type="company",
                    object_id=company_id,
                    detail={"recordings": int(count)},
                )
                print(f"Deleted {int(count)} from {name}.")
            db.commit()
            left = db.scalar(select(func.count(Recording.id))) or 0
            print(f"Done. {left} left.")
            return 0
    finally:
        engine.dispose()


if __name__ == "__main__":
    raise SystemExit(main())
