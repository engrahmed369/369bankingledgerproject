import os
from dotenv import load_dotenv
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, declarative_base

load_dotenv()

a = os.getenv("DB_URL")

if not a:
    raise ValueError("DB_URL missing in .env file")

b = create_engine(a, pool_pre_ping=True)
c = sessionmaker(autocommit=False, autoflush=False, bind=b)
ab = declarative_base()

def dc():
    d = c()
    try:
        yield d
    finally:
        d.close()