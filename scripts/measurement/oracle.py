"""Trusted evaluator for the small SQL fixtures. Only the query arrives from the workspace."""
import json
import sqlite3
import sys


def evaluate(case, query):
    if not query.strip():
        return False
    for check in case["checks"]:
        with sqlite3.connect(":memory:", isolation_level=None) as db:
            db.execute(case["schema"])
            table = db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchone()[0]
            if check["rows"]:
                marks = ",".join("?" for _ in check["rows"][0])
                db.executemany(f"INSERT INTO {table} VALUES ({marks})", check["rows"])
            db.execute("PRAGMA query_only=ON")
            # The oracle only interprets reads of the fixture. Extension loading, attachments,
            # writes and unbounded functions have no role in these acceptance cases.
            def authorize(op, first, second, database, trigger):
                if op == sqlite3.SQLITE_SELECT:
                    return sqlite3.SQLITE_OK
                if op == sqlite3.SQLITE_READ and first == table:
                    return sqlite3.SQLITE_OK
                if op == sqlite3.SQLITE_FUNCTION and second in ("sum", "total", "count", "coalesce", "ifnull"):
                    return sqlite3.SQLITE_OK
                return sqlite3.SQLITE_DENY

            db.set_authorizer(authorize)
            db.set_progress_handler(lambda: 1, 100_000)
            try:
                result = db.execute(query)
                names = [column[0] for column in (result.description or [])]
                rows = [list(row) for row in result.fetchmany(len(check["expected"]) + 1)]
            except sqlite3.Error:
                return False
            if names != case["columns"] or rows != check["expected"]:
                return False
    return True


if __name__ == "__main__":
    if sys.argv[1:] == ["--example"]:
        with open("example.json", encoding="utf8") as example, open("query.sql", encoding="utf8") as sql:
            payload = {"case": json.load(example), "query": sql.read(16_385)}
    else:
        payload = json.load(sys.stdin)
    sys.exit(0 if evaluate(payload["case"], payload["query"]) else 1)
