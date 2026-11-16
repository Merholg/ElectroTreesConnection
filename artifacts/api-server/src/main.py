from __future__ import annotations

import logging
import os
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from flask import Flask, jsonify, request


logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("electrotrees-api")

app = Flask(__name__)
MAX_DXF_BYTES = 20 * 1024 * 1024
app.config["MAX_CONTENT_LENGTH"] = MAX_DXF_BYTES * 2 + 256 * 1024


@app.after_request
def add_cors_headers(response: Any) -> Any:
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
    return response


def database_path() -> Path:
    configured_path = os.environ.get("SQLITE_DATABASE_PATH")
    path = (
        Path(configured_path).expanduser()
        if configured_path
        else Path(__file__).resolve().parents[1] / "data" / "electrotrees.sqlite3"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


@contextmanager
def db_cursor() -> Iterator[tuple[sqlite3.Connection, sqlite3.Cursor]]:
    connection = sqlite3.connect(database_path(), timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    cursor = connection.cursor()
    try:
        yield connection, cursor
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        cursor.close()
        connection.close()


def json_value(value: Any) -> Any:
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return value


def clean_row(row: sqlite3.Row) -> dict[str, Any]:
    return {key: json_value(value) for key, value in dict(row).items()}


def rows(cursor: sqlite3.Cursor) -> list[dict[str, Any]]:
    return [clean_row(row) for row in cursor.fetchall()]


def one(cursor: sqlite3.Cursor) -> dict[str, Any] | None:
    row = cursor.fetchone()
    return clean_row(row) if row else None


def body() -> dict[str, Any]:
    payload = request.get_json(silent=True)
    return payload if isinstance(payload, dict) else {}


def as_int(value: Any, field: str) -> int:
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field} must be an integer") from exc


def as_float(value: Any, field: str) -> float:
    try:
        return float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field} must be a number") from exc


def required_text(payload: dict[str, Any], field: str) -> str:
    value = payload.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} is required")
    return value.strip()


SCHEMA_STATEMENTS = (
    """
    CREATE TABLE IF NOT EXISTS BranchTypes (
      BranchTypeID INTEGER PRIMARY KEY AUTOINCREMENT,
      BranchTypeDescr TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS Points (
      PointID INTEGER PRIMARY KEY AUTOINCREMENT,
      PointCoordX REAL NOT NULL,
      PointCoordY REAL NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS DrawingPlan (
      PlanID INTEGER PRIMARY KEY CHECK (PlanID = 1),
      FileName TEXT NOT NULL,
      Content TEXT NOT NULL,
      UploadedAt TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS Nodes (
      NodeID INTEGER PRIMARY KEY AUTOINCREMENT,
      NodeName TEXT NOT NULL,
      PointID INTEGER NOT NULL,
      UNIQUE (PointID),
      FOREIGN KEY (PointID) REFERENCES Points(PointID)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS Branches (
      BranchID INTEGER PRIMARY KEY AUTOINCREMENT,
      BranchName TEXT NOT NULL,
      BranchBeginNode INTEGER NOT NULL,
      BranchEndNode INTEGER NOT NULL,
      BranchTypeID INTEGER NOT NULL,
      FOREIGN KEY (BranchBeginNode) REFERENCES Nodes(NodeID),
      FOREIGN KEY (BranchEndNode) REFERENCES Nodes(NodeID),
      FOREIGN KEY (BranchTypeID) REFERENCES BranchTypes(BranchTypeID)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_Branches_BeginNode
    ON Branches (BranchBeginNode)
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_Branches_EndNode
    ON Branches (BranchEndNode)
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_Branches_BranchTypeID
    ON Branches (BranchTypeID)
    """,
    """
    CREATE TABLE IF NOT EXISTS TracePoint (
      PointOrder INT NOT NULL,
      BranchID INTEGER NOT NULL,
      PointID INTEGER NOT NULL,
      PRIMARY KEY (BranchID, PointOrder),
      FOREIGN KEY (BranchID) REFERENCES Branches(BranchID) ON DELETE CASCADE,
      FOREIGN KEY (PointID) REFERENCES Points(PointID)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS idx_TracePoint_PointID
    ON TracePoint (PointID)
    """,
)


def ensure_schema() -> None:
    with db_cursor() as (_, cursor):
        for statement in SCHEMA_STATEMENTS:
            cursor.execute(statement)


@app.get("/api/healthz")
def health() -> tuple[Any, int]:
    try:
        with db_cursor() as (_, cursor):
            cursor.execute("SELECT 1 AS ok")
            cursor.fetchone()
        return jsonify({"status": "ok"})
    except Exception as exc:
        logger.exception("Database health check failed")
        return jsonify({"status": "database_unavailable", "error": str(exc)}), 503


@app.get("/api/dashboard")
def dashboard() -> Any:
    with db_cursor() as (_, cursor):
        cursor.execute("SELECT COUNT(*) AS branchTypeCount FROM BranchTypes")
        branch_type_count = one(cursor)["branchTypeCount"]
        cursor.execute("SELECT COUNT(*) AS branchCount FROM Branches")
        branch_count = one(cursor)["branchCount"]
        cursor.execute("SELECT COUNT(*) AS nodeCount FROM Nodes")
        node_count = one(cursor)["nodeCount"]
        cursor.execute("SELECT COUNT(*) AS pointCount FROM Points")
        point_count = one(cursor)["pointCount"]
        cursor.execute("SELECT COUNT(*) AS tracePointCount FROM TracePoint")
        trace_point_count = one(cursor)["tracePointCount"]
        cursor.execute(
            """
            SELECT n.NodeID AS nodeId, n.NodeName AS nodeName,
                   n.PointID AS pointId, p.PointCoordX AS pointCoordX,
                   p.PointCoordY AS pointCoordY
            FROM Nodes n JOIN Points p ON p.PointID = n.PointID
            WHERE NOT EXISTS (
              SELECT 1 FROM Branches b WHERE b.BranchEndNode = n.NodeID
            )
            ORDER BY n.NodeID
            LIMIT 12
            """
        )
        root_nodes = rows(cursor)
        cursor.execute(
            """
            SELECT bt.BranchTypeID AS branchTypeId,
                   bt.BranchTypeDescr AS branchTypeDescr,
                   COUNT(b.BranchID) AS branchCount
            FROM BranchTypes bt
            LEFT JOIN Branches b ON b.BranchTypeID = bt.BranchTypeID
            GROUP BY bt.BranchTypeID, bt.BranchTypeDescr
            ORDER BY branchCount DESC, bt.BranchTypeDescr
            """
        )
        breakdown = rows(cursor)
    return jsonify(
        {
            "branchTypeCount": branch_type_count,
            "branchCount": branch_count,
            "nodeCount": node_count,
            "pointCount": point_count,
            "tracePointCount": trace_point_count,
            "rootNodes": root_nodes,
            "branchTypeBreakdown": breakdown,
        }
    )


def plan_metadata(cursor: sqlite3.Cursor) -> dict[str, Any]:
    cursor.execute(
        """
        SELECT PlanID AS planId, FileName AS fileName,
               length(CAST(Content AS BLOB)) AS sizeBytes,
               UploadedAt AS uploadedAt
        FROM DrawingPlan WHERE PlanID=1
        """
    )
    result = one(cursor)
    if result is None:
        return {
            "hasPlan": False,
            "planId": None,
            "fileName": None,
            "sizeBytes": None,
            "uploadedAt": None,
        }
    return {"hasPlan": True, **result}


@app.get("/api/plan")
def get_plan() -> Any:
    with db_cursor() as (_, cursor):
        return jsonify(plan_metadata(cursor))


@app.get("/api/plan/dxf")
def get_plan_dxf() -> tuple[Any, int] | Any:
    with db_cursor() as (_, cursor):
        cursor.execute(
            "SELECT FileName AS fileName, Content AS content FROM DrawingPlan WHERE PlanID=1"
        )
        result = one(cursor)
    if result is None:
        return jsonify({"error": "No DXF plan has been uploaded"}), 404
    return jsonify(result)


@app.put("/api/plan")
def upload_plan() -> tuple[Any, int] | Any:
    payload = body()
    raw_file_name = payload.get("fileName")
    content = payload.get("content")
    if not isinstance(raw_file_name, str) or not raw_file_name.strip():
        return jsonify({"error": "fileName is required"}), 400
    if not isinstance(content, str) or not content.strip():
        return jsonify({"error": "DXF content is required"}), 400

    file_name = raw_file_name.strip().replace("\\", "/").split("/")[-1]
    if not file_name.lower().endswith(".dxf"):
        return jsonify({"error": "The uploaded file must have a .dxf extension"}), 400

    content_bytes = content.encode("utf-8")
    if len(content_bytes) > MAX_DXF_BYTES:
        return jsonify({"error": "DXF file exceeds the 20 MiB upload limit"}), 413
    upper_content = content.upper()
    if content.startswith("AutoCAD Binary DXF") or "\x00" in content:
        return jsonify(
            {"error": "Binary DXF is not supported yet. Export the drawing as ASCII/text DXF."}
        ), 400
    if "SECTION" not in upper_content or "ENTITIES" not in upper_content or "EOF" not in upper_content:
        return jsonify({"error": "The file does not look like a complete ASCII DXF drawing"}), 400

    uploaded_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with db_cursor() as (_, cursor):
        cursor.execute(
            """
            INSERT INTO DrawingPlan (PlanID, FileName, Content, UploadedAt)
            VALUES (1, ?, ?, ?)
            ON CONFLICT(PlanID) DO UPDATE SET
              FileName=excluded.FileName,
              Content=excluded.Content,
              UploadedAt=excluded.UploadedAt
            """,
            (file_name, content, uploaded_at),
        )
        result = plan_metadata(cursor)
    return jsonify(result)


@app.get("/api/branch-types")
def list_branch_types() -> Any:
    with db_cursor() as (_, cursor):
        cursor.execute("SELECT BranchTypeID AS branchTypeId, BranchTypeDescr AS branchTypeDescr FROM BranchTypes ORDER BY BranchTypeDescr")
        return jsonify(rows(cursor))


@app.post("/api/branch-types")
def create_branch_type() -> tuple[Any, int]:
    try:
        name = required_text(body(), "branchTypeDescr")
        with db_cursor() as (_, cursor):
            cursor.execute("INSERT INTO BranchTypes (BranchTypeDescr) VALUES (?)", (name,))
            new_id = cursor.lastrowid
            cursor.execute("SELECT BranchTypeID AS branchTypeId, BranchTypeDescr AS branchTypeDescr FROM BranchTypes WHERE BranchTypeID = ?", (new_id,))
            result = one(cursor)
        return jsonify(result), 201
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400


@app.patch("/api/branch-types/<int:item_id>")
def update_branch_type(item_id: int) -> Any:
    try:
        name = required_text(body(), "branchTypeDescr")
        with db_cursor() as (_, cursor):
            cursor.execute("UPDATE BranchTypes SET BranchTypeDescr = ? WHERE BranchTypeID = ?", (name, item_id))
            if cursor.rowcount == 0:
                return jsonify({"error": "Branch type not found"}), 404
            cursor.execute("SELECT BranchTypeID AS branchTypeId, BranchTypeDescr AS branchTypeDescr FROM BranchTypes WHERE BranchTypeID = ?", (item_id,))
            return jsonify(one(cursor))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400


@app.delete("/api/branch-types/<int:item_id>")
def delete_branch_type(item_id: int) -> tuple[Any, int]:
    try:
        with db_cursor() as (_, cursor):
            cursor.execute("DELETE FROM BranchTypes WHERE BranchTypeID = ?", (item_id,))
            if cursor.rowcount == 0:
                return jsonify({"error": "Branch type not found"}), 404
        return "", 204
    except sqlite3.IntegrityError:
        return jsonify({"error": "Branch type is still used by branches"}), 409


def branch_select() -> str:
    return """
      SELECT b.BranchID AS branchId, b.BranchName AS branchName,
             b.BranchBeginNode AS branchBeginNode, b.BranchEndNode AS branchEndNode,
             b.BranchTypeID AS branchTypeId, bt.BranchTypeDescr AS branchTypeDescr
      FROM Branches b JOIN BranchTypes bt ON bt.BranchTypeID = b.BranchTypeID
    """


@app.get("/api/branches")
def list_branches() -> Any:
    search = request.args.get("search", "").strip()
    type_id = request.args.get("branchTypeId")
    query = branch_select() + " WHERE 1=1"
    params: list[Any] = []
    if search:
        query += " AND b.BranchName LIKE ?"
        params.append(f"%{search}%")
    if type_id:
        query += " AND b.BranchTypeID = ?"
        params.append(as_int(type_id, "branchTypeId"))
    query += " ORDER BY b.BranchID DESC"
    with db_cursor() as (_, cursor):
        cursor.execute(query, tuple(params))
        return jsonify(rows(cursor))


def branch_payload(payload: dict[str, Any]) -> tuple[str, int, int, int]:
    return (
        required_text(payload, "branchName"),
        as_int(payload.get("branchBeginNode"), "branchBeginNode"),
        as_int(payload.get("branchEndNode"), "branchEndNode"),
        as_int(payload.get("branchTypeId"), "branchTypeId"),
    )


@app.post("/api/branches")
def create_branch() -> tuple[Any, int]:
    try:
        values = branch_payload(body())
        with db_cursor() as (_, cursor):
            cursor.execute(
                "INSERT INTO Branches (BranchName, BranchBeginNode, BranchEndNode, BranchTypeID) VALUES (?, ?, ?, ?)",
                values,
            )
            item_id = cursor.lastrowid
            cursor.execute(branch_select() + " WHERE b.BranchID = ?", (item_id,))
            result = one(cursor)
        return jsonify(result), 201
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except sqlite3.IntegrityError as exc:
        return jsonify({"error": f"Invalid node or branch type reference: {exc}"}), 400


@app.get("/api/branches/<int:item_id>")
def get_branch(item_id: int) -> Any:
    with db_cursor() as (_, cursor):
        cursor.execute(branch_select() + " WHERE b.BranchID = ?", (item_id,))
        result = one(cursor)
    return jsonify(result) if result else (jsonify({"error": "Branch not found"}), 404)


@app.patch("/api/branches/<int:item_id>")
def update_branch(item_id: int) -> Any:
    try:
        values = branch_payload(body())
        with db_cursor() as (_, cursor):
            cursor.execute(
                "UPDATE Branches SET BranchName=?, BranchBeginNode=?, BranchEndNode=?, BranchTypeID=? WHERE BranchID=?",
                (*values, item_id),
            )
            if cursor.rowcount == 0:
                return jsonify({"error": "Branch not found"}), 404
            cursor.execute(branch_select() + " WHERE b.BranchID = ?", (item_id,))
            return jsonify(one(cursor))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except sqlite3.IntegrityError:
        return jsonify({"error": "Invalid node or branch type reference"}), 400


@app.delete("/api/branches/<int:item_id>")
def delete_branch(item_id: int) -> tuple[Any, int]:
    with db_cursor() as (_, cursor):
        cursor.execute("DELETE FROM Branches WHERE BranchID = ?", (item_id,))
        if cursor.rowcount == 0:
            return jsonify({"error": "Branch not found"}), 404
    return "", 204


@app.get("/api/nodes")
def list_nodes() -> Any:
    with db_cursor() as (_, cursor):
        cursor.execute(
            """
            SELECT n.NodeID AS nodeId, n.NodeName AS nodeName,
                   n.PointID AS pointId, p.PointCoordX AS pointCoordX,
                   p.PointCoordY AS pointCoordY
            FROM Nodes n JOIN Points p ON p.PointID = n.PointID
            ORDER BY n.NodeID
            """
        )
        return jsonify(rows(cursor))


@app.post("/api/nodes")
def create_node() -> tuple[Any, int]:
    try:
        payload = body()
        name = required_text(payload, "nodeName")
        point_id = as_int(payload.get("pointId"), "pointId")
        with db_cursor() as (_, cursor):
            cursor.execute("INSERT INTO Nodes (NodeName, PointID) VALUES (?, ?)", (name, point_id))
            item_id = cursor.lastrowid
            cursor.execute(
                """
                SELECT n.NodeID AS nodeId, n.NodeName AS nodeName, n.PointID AS pointId,
                       p.PointCoordX AS pointCoordX, p.PointCoordY AS pointCoordY
                FROM Nodes n JOIN Points p ON p.PointID=n.PointID WHERE n.NodeID=?
                """,
                (item_id,),
            )
            result = one(cursor)
        return jsonify(result), 201
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except sqlite3.IntegrityError:
        return jsonify({"error": "Point does not exist or is already assigned to a node"}), 400


@app.patch("/api/nodes/<int:item_id>")
def update_node(item_id: int) -> Any:
    try:
        payload = body()
        name = required_text(payload, "nodeName")
        point_id = as_int(payload.get("pointId"), "pointId")
        with db_cursor() as (_, cursor):
            cursor.execute("UPDATE Nodes SET NodeName=?, PointID=? WHERE NodeID=?", (name, point_id, item_id))
            if cursor.rowcount == 0:
                return jsonify({"error": "Node not found"}), 404
            cursor.execute(
                """
                SELECT n.NodeID AS nodeId, n.NodeName AS nodeName, n.PointID AS pointId,
                       p.PointCoordX AS pointCoordX, p.PointCoordY AS pointCoordY
                FROM Nodes n JOIN Points p ON p.PointID=n.PointID WHERE n.NodeID=?
                """,
                (item_id,),
            )
            return jsonify(one(cursor))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except sqlite3.IntegrityError:
        return jsonify({"error": "Point does not exist or is already assigned to a node"}), 400


@app.delete("/api/nodes/<int:item_id>")
def delete_node(item_id: int) -> tuple[Any, int]:
    try:
        with db_cursor() as (_, cursor):
            cursor.execute("DELETE FROM Nodes WHERE NodeID=?", (item_id,))
            if cursor.rowcount == 0:
                return jsonify({"error": "Node not found"}), 404
        return "", 204
    except sqlite3.IntegrityError:
        return jsonify({"error": "Node is referenced by a branch"}), 409


@app.get("/api/points")
def list_points() -> Any:
    with db_cursor() as (_, cursor):
        cursor.execute("SELECT PointID AS pointId, PointCoordX AS pointCoordX, PointCoordY AS pointCoordY FROM Points ORDER BY PointID")
        return jsonify(rows(cursor))


@app.post("/api/points")
def create_point() -> tuple[Any, int]:
    try:
        payload = body()
        x = as_float(payload.get("pointCoordX"), "pointCoordX")
        y = as_float(payload.get("pointCoordY"), "pointCoordY")
        with db_cursor() as (_, cursor):
            cursor.execute("INSERT INTO Points (PointCoordX, PointCoordY) VALUES (?, ?)", (x, y))
            item_id = cursor.lastrowid
            cursor.execute("SELECT PointID AS pointId, PointCoordX AS pointCoordX, PointCoordY AS pointCoordY FROM Points WHERE PointID=?", (item_id,))
            result = one(cursor)
        return jsonify(result), 201
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400


@app.patch("/api/points/<int:item_id>")
def update_point(item_id: int) -> Any:
    try:
        payload = body()
        x = as_float(payload.get("pointCoordX"), "pointCoordX")
        y = as_float(payload.get("pointCoordY"), "pointCoordY")
        with db_cursor() as (_, cursor):
            cursor.execute("UPDATE Points SET PointCoordX=?, PointCoordY=? WHERE PointID=?", (x, y, item_id))
            if cursor.rowcount == 0:
                return jsonify({"error": "Point not found"}), 404
            cursor.execute("SELECT PointID AS pointId, PointCoordX AS pointCoordX, PointCoordY AS pointCoordY FROM Points WHERE PointID=?", (item_id,))
            return jsonify(one(cursor))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400


@app.delete("/api/points/<int:item_id>")
def delete_point(item_id: int) -> tuple[Any, int]:
    try:
        with db_cursor() as (_, cursor):
            cursor.execute("DELETE FROM Points WHERE PointID=?", (item_id,))
            if cursor.rowcount == 0:
                return jsonify({"error": "Point not found"}), 404
        return "", 204
    except sqlite3.IntegrityError:
        return jsonify({"error": "Point is referenced by a node or trace"}), 409


@app.get("/api/branches/<int:branch_id>/trace")
def list_trace_points(branch_id: int) -> Any:
    with db_cursor() as (_, cursor):
        cursor.execute(
            """
            SELECT t.PointOrder AS pointOrder, t.BranchID AS branchId,
                   t.PointID AS pointId, p.PointCoordX AS pointCoordX,
                   p.PointCoordY AS pointCoordY
            FROM TracePoint t JOIN Points p ON p.PointID=t.PointID
            WHERE t.BranchID=? ORDER BY t.PointOrder
            """,
            (branch_id,),
        )
        return jsonify(rows(cursor))


@app.post("/api/branches/<int:branch_id>/trace")
def create_trace_point(branch_id: int) -> tuple[Any, int]:
    try:
        payload = body()
        point_order = as_int(payload.get("pointOrder"), "pointOrder")
        point_id = as_int(payload.get("pointId"), "pointId")
        with db_cursor() as (_, cursor):
            cursor.execute("INSERT INTO TracePoint (PointOrder, BranchID, PointID) VALUES (?,?,?)", (point_order, branch_id, point_id))
            cursor.execute(
                """
                SELECT t.PointOrder AS pointOrder, t.BranchID AS branchId,
                       t.PointID AS pointId, p.PointCoordX AS pointCoordX,
                       p.PointCoordY AS pointCoordY
                FROM TracePoint t JOIN Points p ON p.PointID=t.PointID
                WHERE t.BranchID=? AND t.PointOrder=?
                """,
                (branch_id, point_order),
            )
            result = one(cursor)
        return jsonify(result), 201
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except sqlite3.IntegrityError:
        return jsonify({"error": "Branch or point does not exist, or this order already exists"}), 400


@app.put("/api/branches/<int:branch_id>/trace")
def reorder_trace_points(branch_id: int) -> tuple[Any, int]:
    payload = body()
    raw_point_ids = payload.get("pointIds")
    if not isinstance(raw_point_ids, list) or any(
        not isinstance(point_id, int) or isinstance(point_id, bool)
        for point_id in raw_point_ids
    ):
        return jsonify({"error": "pointIds must be an array of integer point IDs"}), 400

    point_ids = raw_point_ids
    if len(point_ids) != len(set(point_ids)):
        return jsonify({"error": "A tracing point cannot appear more than once"}), 400

    try:
        with db_cursor() as (_, cursor):
            cursor.execute("SELECT BranchID FROM Branches WHERE BranchID=?", (branch_id,))
            if cursor.fetchone() is None:
                return jsonify({"error": "Branch not found"}), 404

            if point_ids:
                placeholders = ",".join("?" for _ in point_ids)
                cursor.execute(
                    f"SELECT PointID FROM Points WHERE PointID IN ({placeholders})",
                    tuple(point_ids),
                )
                existing_point_ids = {row["PointID"] for row in cursor.fetchall()}
                if existing_point_ids != set(point_ids):
                    return jsonify({"error": "One or more tracing points do not exist"}), 400

            cursor.execute("DELETE FROM TracePoint WHERE BranchID=?", (branch_id,))
            cursor.executemany(
                "INSERT INTO TracePoint (PointOrder, BranchID, PointID) VALUES (?,?,?)",
                [
                    (point_order, branch_id, point_id)
                    for point_order, point_id in enumerate(point_ids, start=1)
                ],
            )
            cursor.execute(
                """
                SELECT t.PointOrder AS pointOrder, t.BranchID AS branchId,
                       t.PointID AS pointId, p.PointCoordX AS pointCoordX,
                       p.PointCoordY AS pointCoordY
                FROM TracePoint t JOIN Points p ON p.PointID=t.PointID
                WHERE t.BranchID=? ORDER BY t.PointOrder
                """,
                (branch_id,),
            )
            result = rows(cursor)
        return jsonify(result)
    except sqlite3.IntegrityError:
        return jsonify({"error": "Could not update tracing point order"}), 400


@app.delete("/api/trace/<int:branch_id>/<int:point_order>")
def delete_trace_point(branch_id: int, point_order: int) -> tuple[Any, int]:
    with db_cursor() as (_, cursor):
        cursor.execute("DELETE FROM TracePoint WHERE BranchID=? AND PointOrder=?", (branch_id, point_order))
        if cursor.rowcount == 0:
            return jsonify({"error": "Trace point not found"}), 404
    return "", 204


@app.errorhandler(ValueError)
def handle_value_error(error: ValueError) -> tuple[Any, int]:
    return jsonify({"error": str(error)}), 400


@app.errorhandler(sqlite3.Error)
def handle_database_error(error: sqlite3.Error) -> tuple[Any, int]:
    logger.exception("Database request failed")
    return jsonify({"error": "Database request failed", "detail": str(error)}), 503


@app.errorhandler(413)
def handle_upload_too_large(_: Any) -> tuple[Any, int]:
    return jsonify({"error": "Request exceeds the 20 MiB DXF upload limit"}), 413


def initialize_database() -> None:
    try:
        ensure_schema()
        logger.info("SQLite schema is ready at %s", database_path())
    except Exception:
        logger.exception("Could not initialize SQLite schema")


initialize_database()


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "5000")))