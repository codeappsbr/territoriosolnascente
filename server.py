#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Servidor de sincronização — Mapas de Território.

- Serve os arquivos estáticos (index.html, style.css, dados.js, app.js)
- API REST com banco SQLite compartilhado (mapa-territorio.db)
- SSE (/api/events) para avisar todos os navegadores sobre alterações

Requisitos: apenas Python 3 (biblioteca padrão). Sem dependências externas.

Executar:
    python server.py

Depois acesse:
    http://localhost:8766  (neste computador)
    http://<IP-DA-MAQUINA>:8766  (nos demais dispositivos da rede)

Quando o Firestore estiver configurado, o navegador usa ele e este servidor
fica apenas como alternativa para a rede local.
"""

import json
import mimetypes
import os
import socket
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "mapa-territorio.db"
PORT = int(os.environ.get("PORT", "8766"))

# Mesmas quadras de dados.js (ordem e nomes idênticos aos do mapa).
QUADRAS = [
    ("T01-Q1", "T01"), ("T01-Q2", "T01"), ("T01-Q3", "T01"),
    ("T01-Q4", "T01"), ("T01-Q5", "T01"), ("T01-Q6", "T01"),
    ("T01-Q7", "T01"), ("T01-Q8", "T01"), ("T01-Q9", "T01"),
    ("T01-Q10", "T01"), ("T01-Q011", "T01"),
    ("T02-Q1", "T02"), ("T02-Q2", "T02"), ("T02-Q3", "T02"),
    ("T02-Q4", "T02"), ("T02-Q5", "T02"), ("T02-Q6", "T02"),
]
MAPA_TERRITORIO = dict(QUADRAS)
STATUS_VALIDOS = {"pendente", "andamento", "visitada", "revisitar"}
FIELDS = ("nome", "territorio", "status", "responsavel", "data", "obs", "updatedAt")

lock = threading.Lock()
condition = threading.Condition(lock)
db = sqlite3.connect(DB_PATH, check_same_thread=False)
db.row_factory = sqlite3.Row
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA synchronous=NORMAL")


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def get_version():
    row = db.execute("SELECT value FROM meta WHERE key='version'").fetchone()
    return int(row[0]) if row else 0


def bump_version():
    """Chamada SEMPRE com `lock` adquirido."""
    db.execute("UPDATE meta SET value = value + 1 WHERE key='version'")
    db.commit()
    condition.notify_all()


def clean_payload(payload, nome=None):
    nome = nome or str(payload.get("nome") or "")
    territorio = str(payload.get("territorio") or MAPA_TERRITORIO.get(nome, ""))
    status = str(payload.get("status") or "pendente")
    result = {
        "nome": nome,
        "territorio": territorio,
        "status": status if status in STATUS_VALIDOS else "pendente",
        "responsavel": str(payload.get("responsavel") or ""),
        "data": str(payload.get("data") or ""),
        "obs": str(payload.get("obs") or ""),
        "updatedAt": str(payload.get("updatedAt") or now_iso()),
    }
    return result


def save_quadra(payload, nome=None):
    values = clean_payload(payload, nome)
    columns = ", ".join(FIELDS)
    placeholders = ", ".join("?" for _ in FIELDS)
    updates = ", ".join("%s=excluded.%s" % (field, field) for field in FIELDS if field != "nome")
    db.execute(
        "INSERT INTO quadras (%s) VALUES (%s) "
        "ON CONFLICT(nome) DO UPDATE SET %s" % (columns, placeholders, updates),
        tuple(values[field] for field in FIELDS),
    )


def seed_if_needed():
    with lock:
        db.execute("""
            CREATE TABLE IF NOT EXISTS quadras (
                nome TEXT PRIMARY KEY,
                territorio TEXT NOT NULL,
                status TEXT NOT NULL,
                responsavel TEXT NOT NULL DEFAULT '',
                data TEXT NOT NULL DEFAULT '',
                obs TEXT NOT NULL DEFAULT '',
                updatedAt TEXT NOT NULL
            )
        """)
        db.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)")
        db.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('version', 0)")
        db.commit()

        seeded = db.execute("SELECT value FROM meta WHERE key='seeded'").fetchone()
        if not seeded:
            timestamp = now_iso()
            for nome, territorio in QUADRAS:
                save_quadra({
                    "nome": nome, "territorio": territorio, "status": "pendente",
                    "responsavel": "", "data": "", "obs": "", "updatedAt": timestamp,
                })
            db.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('seeded', 1)")
            bump_version()


def reset_territorio(territorio):
    with lock:
        timestamp = now_iso()
        for nome, dono in QUADRAS:
            if dono == territorio:
                save_quadra({
                    "nome": nome, "territorio": territorio, "status": "pendente",
                    "responsavel": "", "data": "", "obs": "", "updatedAt": timestamp,
                })
        bump_version()


def row_to_dict(row):
    return dict(row) if row else None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "MapaTerritorioSync/1.0"

    def log_message(self, fmt, *args):
        print("[%s] %s" % (self.address_string(), fmt % args), flush=True)

    # ---------- respostas ----------
    def cors_headers(self, extra=None):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        if extra:
            for key, value in extra.items():
                self.send_header(key, value)

    def send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.cors_headers({
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": str(len(body)),
            "Cache-Control": "no-store",
        })
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, message, status=400):
        self.send_json({"error": message}, status)

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    # ---------- SSE ----------
    def handle_events(self):
        self.send_response(200)
        self.cors_headers({
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        })
        self.end_headers()

        query = parse_qs(urlparse(self.path).query)
        try:
            last_seen = int(query.get("since", ["0"])[0])
        except (TypeError, ValueError):
            last_seen = 0

        client_id = uuid.uuid4().hex[:8]
        print("[SSE] cliente conectado: %s" % client_id, flush=True)
        try:
            while True:
                with lock:
                    version = get_version()
                if version > last_seen:
                    last_seen = version
                    payload = json.dumps({"type": "change", "version": version}, ensure_ascii=False)
                    self.wfile.write(("data: %s\n\n" % payload).encode("utf-8"))
                    self.wfile.flush()
                with condition:
                    condition.wait(timeout=15)
                self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            print("[SSE] cliente desconectado: %s" % client_id, flush=True)

    # ---------- arquivos estáticos ----------
    def serve_static(self, path):
        relative = path.lstrip("/") or "index.html"
        target = (BASE_DIR / relative).resolve()
        if BASE_DIR not in target.parents and target != BASE_DIR:
            return self.send_error_json("Acesso negado", 403)
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            return self.send_error_json("Arquivo não encontrado", 404)
        body = target.read_bytes()
        mime = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        self.send_response(200)
        self.cors_headers({
            "Content-Type": mime + ("; charset=utf-8" if mime.startswith("text/") else ""),
            "Content-Length": str(len(body)),
            "Cache-Control": "no-cache",
        })
        self.end_headers()
        self.wfile.write(body)

    # ---------- rotas ----------
    def do_OPTIONS(self):
        self.send_response(204)
        self.cors_headers()
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/health":
                return self.send_json({"ok": True, "app": "mapa-territorio-web", "version": get_version()})
            if path == "/api/quadras":
                with lock:
                    rows = db.execute("SELECT * FROM quadras ORDER BY nome").fetchall()
                    quadras = {}
                    for row in rows:
                        item = row_to_dict(row)
                        quadras[item["nome"]] = item
                    version = get_version()
                return self.send_json({"quadras": quadras, "version": version})
            if path == "/api/events":
                return self.handle_events()
            return self.serve_static(path)
        except Exception as error:
            return self.send_error_json(str(error), 500)

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            payload = self.read_json()
        except (ValueError, UnicodeDecodeError) as error:
            return self.send_error_json("JSON inválido: %s" % error, 400)

        try:
            if path == "/api/quadras":
                nome = str(payload.get("nome") or "")
                if not nome:
                    return self.send_error_json("Nome da quadra obrigatório", 400)
                with lock:
                    save_quadra(payload, nome)
                    bump_version()
                    version = get_version()
                return self.send_json({"ok": True, "version": version}, 201)

            if path == "/api/quadras/reset":
                territorio = str(payload.get("territorio") or "")
                if not territorio:
                    return self.send_error_json("Território obrigatório", 400)
                reset_territorio(territorio)
                with lock:
                    version = get_version()
                return self.send_json({"ok": True, "version": version})

            return self.send_error_json("Rota não encontrada", 404)
        except Exception as error:
            return self.send_error_json(str(error), 500)


def lan_ip():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


def main():
    seed_if_needed()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    print("=" * 62, flush=True)
    print("Mapas de Território — servidor sincronizado", flush=True)
    print("Banco de dados: %s" % DB_PATH, flush=True)
    print("Local:    http://localhost:%d" % PORT, flush=True)
    print("Rede:     http://%s:%d" % (lan_ip(), PORT), flush=True)
    print("Encerrar: Ctrl+C", flush=True)
    print("=" * 62, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor encerrado.", flush=True)
    finally:
        server.server_close()
        db.close()


if __name__ == "__main__":
    main()
