"""
Repertório Sol Maior — Backend Flask + PostgreSQL
"""
import base64
import hmac
import io
import ipaddress
import json
import os
import re
import threading
import time
import traceback
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import wraps
from urllib.parse import urlparse

import psycopg2
import requests
from bs4 import BeautifulSoup
from flask import Flask, jsonify, render_template, request, send_file
from google import genai
from google.genai import types as genai_types
from psycopg2.extras import RealDictCursor
from werkzeug.exceptions import HTTPException

from cifra_utils import (
    ACORDE_RE,
    ENHAR,
    INVISIVEIS_RE,
    LIXO_TITULO_RE,
    NOTAS,
    NOTAS_BEMOL,
    SECOES_PDF,
    TONS_BEMOL,
    eh_linha_acordes,
    eh_secao,
    indent,
    limpar_cifra,
    limpar_tabela,
    limpar_texto,
    lista_json,
    nome_secao,
    normaliza,
    parse_moises_pdf,
    pdf_txt,
    remove_acentos,
    sanitizar_pdf,
    tom_apos_st,
    transpoe_acorde,
    transpoe_cifra,
    transpoe_linha,
    transpoe_tabela,
    usar_bemol,
)
from pdf_gen import (
    cifra_flowables,
    gerar_pdf_musica,
    gerar_pdf_repertorio,
    grade_flowables,
)

app = Flask(__name__)
DATABASE_URL = os.environ.get("DATABASE_URL")

_ADMIN_DEFAULT = "solmaior123"
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", _ADMIN_DEFAULT)
if ADMIN_PASSWORD == _ADMIN_DEFAULT:
    print("[segurança] AVISO: ADMIN_PASSWORD não definida — usando senha padrão. Defina ADMIN_PASSWORD no ambiente.")


def admin_required(f):
    @wraps(f)
    def decorated_function(*args, **kwargs):
        pw = request.headers.get("X-Admin-Password") or ""
        if not pw or not hmac.compare_digest(pw, ADMIN_PASSWORD):
            return jsonify({'erro': 'Senha de administrador inválida ou não fornecida'}), 401
        return f(*args, **kwargs)
    return decorated_function


def validar_url_externa(url):
    """Aceita apenas http(s) público, bloqueando hosts locais ou IPs privados (SSRF)."""
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ('http', 'https') or not parsed.hostname:
        return False
    host = parsed.hostname.lower().strip('.')
    if host in ('localhost', '0.0.0.0') or host.endswith(('.local', '.internal')):
        return False
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            return False
    except ValueError:
        pass
    return True


# ─── Banco de dados ────────────────────────────────────────────────────────────
_db_local = threading.local()
DB_OCIOSA_S = 20  # depois disso a conexão é testada antes de ser reaproveitada

def urls_pooler(url):
    """O host direto do Supabase (db.<ref>.supabase.co) só tem IPv6, que o Vercel não alcança.
    Devolve as URLs equivalentes pelo pooler (IPv4) do mesmo projeto."""
    m = re.match(r'^(\w+://)([^:@/]+)(:[^@]*)?@db\.([a-z0-9]+)\.supabase\.co(?::\d+)?(/.*)?$', url or '')
    if not m: return []
    esquema, usuario, senha, ref, resto = m.groups()
    regiao = os.environ.get('SUPABASE_REGION', 'us-west-2')
    return [f"{esquema}{usuario}.{ref}{senha or ''}@{p}-{regiao}.pooler.supabase.com:6543{resto or '/postgres'}"
            for p in ('aws-0', 'aws-1')]

_db_url_ok = None

def conectar_db():
    # Supabase/PostgreSQL na nuvem geralmente exige SSL
    global _db_url_ok
    erro = None
    for url in ([_db_url_ok] if _db_url_ok else [DATABASE_URL] + urls_pooler(DATABASE_URL)):
        try:
            conn = psycopg2.connect(url, cursor_factory=RealDictCursor, sslmode='require', connect_timeout=8)
            _db_url_ok = url
            return conn
        except psycopg2.OperationalError as e:
            erro = erro or e
    _db_url_ok = None
    raise erro

def descartar_db():
    conn, _db_local.conn = getattr(_db_local, 'conn', None), None
    try:
        if conn is not None: conn.close()
    except Exception:
        pass

@contextmanager
def get_db():
    # Abrir conexão custa ~1s; cada thread reaproveita a sua entre os pedidos
    conn = getattr(_db_local, 'conn', None)
    if conn is not None and (conn.closed or time.monotonic() - _db_local.usada > DB_OCIOSA_S):
        try:
            if conn.closed: raise psycopg2.InterfaceError('fechada')
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
            conn.rollback()
        except Exception:
            descartar_db()
            conn = None
    if conn is None:
        conn = _db_local.conn = conectar_db()
    try:
        yield conn
    except BaseException:
        descartar_db()
        raise
    else:
        try:
            conn.rollback()  # sem efeito depois de commit; não deixa transação aberta
            _db_local.usada = time.monotonic()
        except Exception:
            descartar_db()

def init_db():
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("""
            CREATE TABLE IF NOT EXISTS musicas (
                id          TEXT PRIMARY KEY,
                titulo      TEXT NOT NULL,
                artista     TEXT NOT NULL,
                tom         TEXT NOT NULL DEFAULT 'C',
                tom_original TEXT NOT NULL DEFAULT 'C',
                cifra_json  TEXT NOT NULL DEFAULT '[]',
                tabela_json TEXT NOT NULL DEFAULT '[]',
                url_origem  TEXT,
                criado_em   TEXT NOT NULL,
                atualizado_em TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS repertorios (
                id        TEXT PRIMARY KEY,
                nome      TEXT NOT NULL,
                criado_em TEXT NOT NULL,
                atualizado_em TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS repertorio_musicas (
                repertorio_id TEXT NOT NULL,
                musica_id     TEXT NOT NULL,
                posicao       INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (repertorio_id, musica_id),
                FOREIGN KEY (repertorio_id) REFERENCES repertorios(id) ON DELETE CASCADE,
                FOREIGN KEY (musica_id)     REFERENCES musicas(id)      ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS backups (
                id        TEXT PRIMARY KEY,
                criado_em TEXT NOT NULL,
                motivo    TEXT NOT NULL,
                musicas   INTEGER NOT NULL,
                dados     TEXT NOT NULL
            );
            """)
            # Migração: adiciona colunas novas se ainda não existirem
            for col_sql in [
                "ALTER TABLE musicas ADD COLUMN IF NOT EXISTS favorito BOOLEAN DEFAULT FALSE",
                "ALTER TABLE musicas ADD COLUMN IF NOT EXISTS tags TEXT DEFAULT '[]'",
                "ALTER TABLE musicas ADD COLUMN IF NOT EXISTS bpm INTEGER",
                "ALTER TABLE musicas ADD COLUMN IF NOT EXISTS duracao_min FLOAT",
                "ALTER TABLE musicas ADD COLUMN IF NOT EXISTS notas TEXT DEFAULT ''",
            ]:
                cur.execute(col_sql)
        conn.commit()

def gen_id():
    import uuid
    return str(uuid.uuid4())[:8]

def agora_utc():
    return datetime.now(timezone.utc).replace(tzinfo=None)

def now_iso():
    return agora_utc().isoformat()

# ─── Fetch web para importação ─────────────────────────────────────────────────

def _fetch_direct(url):
    """Busca direta — funciona local e em sites sem proteção anti-bot."""
    headers = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        'Accept-Encoding': 'gzip, deflate, br',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Upgrade-Insecure-Requests': '1',
    }
    resp = requests.get(url, headers=headers, timeout=15, allow_redirects=True)
    resp.raise_for_status()
    resp.encoding = resp.apparent_encoding or 'utf-8'

    # Se foi bloqueado por Cloudflare ou similar (mesmo retornando status 200)
    text_lower = resp.text.lower()
    if any(marker in text_lower for marker in ['cloudflare', 'ray id', 'captcha', 'verify you are human', 'checking your browser', 'ddos-guard', 'unusual activity']):
        mock_resp = requests.Response()
        mock_resp.status_code = 403
        raise requests.HTTPError("Bloqueio anti-bot Cloudflare detectado na requisição direta", response=mock_resp)

    soup = BeautifulSoup(resp.text, 'html.parser')

    # Para o Cifra Club, valida se contêiner de cifra existe na página obtida
    if 'cifraclub.com.br' in url:
        has_cifra = (
            soup.find('div', class_='cifra_cnt') or 
            soup.find('div', id='cifra_cnt') or 
            soup.find('pre') or 
            soup.find('article', class_='cifra')
        )
        if not has_cifra:
            mock_resp = requests.Response()
            mock_resp.status_code = 403
            raise requests.HTTPError("Contêiner de cifra do Cifra Club não localizado na página direta", response=mock_resp)

    for s in soup(['script', 'style', 'header', 'footer', 'nav', 'aside', 'iframe', 'noscript']):
        s.decompose()
    candidates = [
        soup.find('div', class_='cifra_cnt'),
        soup.find('div', id='cifra_cnt'),
        soup.find('article', class_='cifra'),
        soup.find('pre'),
        soup.find('div', class_=re.compile(r'cifra|chord|lyric', re.I)),
        soup.find('main'),
        soup.find('article'),
    ]
    main_content = next((c for c in candidates if c), soup.find('body') or soup)
    return main_content.get_text(separator='\n', strip=True)[:20000]

class ProxyFetchError(Exception):
    """Erro vindo do proxy de fallback (Jina), não do site original."""
    def __init__(self, status_code, message):
        self.status_code = status_code
        super().__init__(message)

def _fetch_jina(url):
    """Fallback via Jina Reader (r.jina.ai) — proxy gratuito que renderiza a página
    e devolve texto limpo. Bypassa Cloudflare e similar.
    Retry com backoff em 503/429 (rate limit ou origem temporariamente indisponível)."""
    proxy_url = f"https://r.jina.ai/{url}"
    headers = {
        'Accept': 'text/plain',
        'User-Agent': 'Mozilla/5.0',
        'X-Return-Format': 'text',
    }
    api_key = os.environ.get('JINA_API_KEY')
    if api_key:
        headers['Authorization'] = f'Bearer {api_key}'

    delays = [0, 2, 5]  # 3 tentativas
    last_status = None
    for i, delay in enumerate(delays):
        if delay:
            time.sleep(delay)
        try:
            resp = requests.get(proxy_url, headers=headers, timeout=30)
            if resp.status_code in (429, 503) and i < len(delays) - 1:
                last_status = resp.status_code
                print(f"Jina retornou {resp.status_code}, tentativa {i+1}/{len(delays)}…")
                continue
            resp.raise_for_status()
            return resp.text[:20000]
        except requests.HTTPError as e:
            sc = e.response.status_code if e.response is not None else None
            raise ProxyFetchError(sc, f"Jina Reader retornou HTTP {sc}") from e
    raise ProxyFetchError(last_status, f"Jina Reader continuou retornando {last_status} após retries")

def get_web_content(url):
    try:
        return _fetch_direct(url)
    except requests.HTTPError as e:
        sc = e.response.status_code if e.response is not None else None
        # Cloudflare / WAF típicos: tenta fallback via Jina Reader
        if sc in (401, 403, 429, 503):
            print(f"Direto retornou {sc}, tentando via Jina Reader…")
            return _fetch_jina(url)
        raise

@app.errorhandler(Exception)
def handle_exception(e):
    # Deixa 404, 405, etc. passarem com seu status correto
    if isinstance(e, HTTPException):
        return jsonify({"erro": e.description, "tipo": e.name}), e.code
    # O detalhe técnico fica no log do Vercel e em "detalhe"; a tela mostra só "erro"
    traceback.print_exc()
    detalhe = f"{type(e).__name__}: {e}"[:300]
    if isinstance(e, (psycopg2.OperationalError, psycopg2.InterfaceError)):
        return jsonify({"erro": "Não foi possível falar com o banco de dados agora. Tente de novo em instantes.",
                        "tipo": type(e).__name__, "detalhe": detalhe}), 503
    return jsonify({"erro": "Algo deu errado no servidor. Tente de novo; se continuar, avise com o horário do erro.",
                    "tipo": type(e).__name__, "detalhe": detalhe}), 500

@app.route('/favicon.ico')
def favicon():
    from flask import send_from_directory
    return send_from_directory('static', 'favicon.svg', mimetype='image/svg+xml')

# ─── Rotas: Músicas ────────────────────────────────────────────────────────────
@app.route('/')
def index():
    return render_template('index.html')

@app.route('/sw.js')
def service_worker():
    from flask import send_from_directory
    resp = send_from_directory('static', 'sw.js', mimetype='application/javascript')
    resp.headers['Service-Worker-Allowed'] = '/'
    resp.headers['Cache-Control'] = 'no-cache'
    return resp

@app.route('/api/musicas', methods=['GET'])
def listar_musicas():
    q        = request.args.get('q', '')
    favorito = request.args.get('favorito', '')
    tom      = request.args.get('tom', '')
    tag      = request.args.get('tag', '')
    conditions, params = [], []
    if favorito == '1':
        conditions.append("favorito = TRUE")
    if tom:
        conditions.append("tom = %s")
        params.append(tom)
    where = ('WHERE ' + ' AND '.join(conditions)) if conditions else ''
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute(f"SELECT * FROM musicas {where} ORDER BY titulo", params)
            rows = cur.fetchall()
            result = []
            q_norm = remove_acentos(q).lower() if q else ''
            for r in rows:
                m = dict(r)
                m['tags'] = json.loads(m.get('tags') or '[]')
                if tag and tag not in m['tags']:
                    continue
                if q_norm:
                    tit_norm = remove_acentos(m.get('titulo','')).lower()
                    art_norm = remove_acentos(m.get('artista','')).lower()
                    tom_norm = remove_acentos(m.get('tom','')).lower()
                    if q_norm not in tit_norm and q_norm not in art_norm and q_norm not in tom_norm:
                        continue
                result.append(m)
            return jsonify(result)

@app.route('/api/musicas', methods=['POST'])
@admin_required
def criar_musica():
    d = request.json
    mid = d.get('id') or gen_id()
    n = now_iso()
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """INSERT INTO musicas (id, titulo, artista, tom, tom_original, cifra_json, tabela_json,
                       url_origem, favorito, tags, bpm, duracao_min, notas, criado_em, atualizado_em)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                   ON CONFLICT (id) DO NOTHING""",
                (mid, limpar_texto(d['titulo']).strip(), limpar_texto(d['artista']).strip(),
                 d.get('tom','C'), d.get('tom_original') or d.get('tom','C'),
                 json.dumps(limpar_cifra(d.get('cifra_tradicional', [])), ensure_ascii=False),
                 json.dumps(limpar_tabela(d.get('tabela', [])), ensure_ascii=False),
                 d.get('url_origem'), d.get('favorito', False),
                 json.dumps(d.get('tags', []), ensure_ascii=False),
                 d.get('bpm'), d.get('duracao_min'), d.get('notas', ''), n, n)
            )
        conn.commit()
    return jsonify({'id': mid, 'ok': True})

@app.route('/api/musicas/<mid>', methods=['GET'])
def get_musica(mid):
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM musicas WHERE id=%s", (mid,))
            row = cur.fetchone()
            if not row: return jsonify({'erro': 'Não encontrada'}), 404
            m = dict(row)
            m['cifra_tradicional'] = json.loads(m['cifra_json'])
            m['tabela'] = json.loads(m['tabela_json'])
            m['tags'] = json.loads(m['tags'] or '[]')
            return jsonify(m)

@app.route('/api/musicas/<mid>', methods=['PUT'])
@admin_required
def atualizar_musica(mid):
    d = request.json
    n = now_iso()
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM musicas WHERE id=%s", (mid,))
            row = cur.fetchone()
            if not row: return jsonify({'erro': 'Não encontrada'}), 404
            cur.execute("""
                UPDATE musicas SET
                    titulo=%s, artista=%s, tom=%s, tom_original=%s,
                    cifra_json=%s, tabela_json=%s, url_origem=%s,
                    favorito=%s, tags=%s, bpm=%s, duracao_min=%s, notas=%s,
                    atualizado_em=%s
                WHERE id=%s
            """, (
                limpar_texto(d.get('titulo', row['titulo'])).strip(),
                limpar_texto(d.get('artista', row['artista'])).strip(),
                d.get('tom', row['tom']),
                d.get('tom_original', row['tom_original']),
                json.dumps(limpar_cifra(d.get('cifra_tradicional', json.loads(row['cifra_json']))), ensure_ascii=False),
                json.dumps(limpar_tabela(d.get('tabela', json.loads(row['tabela_json']))), ensure_ascii=False),
                d.get('url_origem', row['url_origem']),
                d.get('favorito', row.get('favorito', False)),
                json.dumps(d.get('tags', json.loads(row.get('tags') or '[]')), ensure_ascii=False),
                d.get('bpm', row.get('bpm')),
                d.get('duracao_min', row.get('duracao_min')),
                d.get('notas', row.get('notas', '')),
                n, mid
            ))
        conn.commit()
    return jsonify({'ok': True})

@app.route('/api/musicas/<mid>', methods=['DELETE'])
@admin_required
def deletar_musica(mid):
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM repertorio_musicas WHERE musica_id=%s", (mid,))
            cur.execute("DELETE FROM musicas WHERE id=%s", (mid,))
        conn.commit()
    return jsonify({'ok': True})

@app.route('/api/musicas/<mid>/juntar', methods=['POST'])
@admin_required
def juntar_musicas(mid):
    # Junta cópias duplicadas em <mid>: herda lugar nos repertórios e cifra/grade que faltarem
    ids = [i for i in (request.json or {}).get('ids', []) if i != mid]
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT cifra_json, tabela_json FROM musicas WHERE id=%s", (mid,))
            alvo = cur.fetchone()
            if not alvo: return jsonify({'erro': 'Não encontrada'}), 404
            if not ids: return jsonify({'ok': True, 'juntadas': 0})
            salvar_backup(cur, 'antes de juntar duplicadas')
            cifra, tabela = json.loads(alvo['cifra_json'] or '[]'), json.loads(alvo['tabela_json'] or '[]')
            juntadas = 0
            for dup in ids:
                cur.execute("SELECT cifra_json, tabela_json FROM musicas WHERE id=%s", (dup,))
                row = cur.fetchone()
                if not row: continue
                if not cifra: cifra = json.loads(row['cifra_json'] or '[]')
                if not tabela: tabela = json.loads(row['tabela_json'] or '[]')
                cur.execute("""INSERT INTO repertorio_musicas (repertorio_id, musica_id, posicao)
                               SELECT repertorio_id, %s, posicao FROM repertorio_musicas WHERE musica_id=%s
                               ON CONFLICT DO NOTHING""", (mid, dup))
                cur.execute("DELETE FROM repertorio_musicas WHERE musica_id=%s", (dup,))
                cur.execute("DELETE FROM musicas WHERE id=%s", (dup,))
                juntadas += 1
            cur.execute("UPDATE musicas SET cifra_json=%s, tabela_json=%s, atualizado_em=%s WHERE id=%s",
                        (json.dumps(cifra, ensure_ascii=False), json.dumps(tabela, ensure_ascii=False), now_iso(), mid))
        conn.commit()
    return jsonify({'ok': True, 'juntadas': juntadas})

@app.route('/api/musicas/<mid>/transpor', methods=['POST'])
@admin_required
def transpor_musica(mid):
    d = request.json
    st = int(d.get('semitones', 0))
    reset = d.get('reset', False)
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM musicas WHERE id=%s", (mid,))
            row = cur.fetchone()
            if not row: return jsonify({'erro': 'Não encontrada'}), 404
            cifra = limpar_cifra(json.loads(row['cifra_json']))
            tabela = limpar_tabela(json.loads(row['tabela_json']))
            tom_orig = row['tom_original']

            if reset:
                # Calcula semitones de volta
                tom_atual = row['tom']
                ra = re.match(r'^([A-G][b#]?)', normaliza(tom_atual))
                ro = re.match(r'^([A-G][b#]?)', normaliza(tom_orig))
                novo_tom = tom_orig
                bemol = usar_bemol(novo_tom)
                if ra and ro and ra.group(1) in NOTAS and ro.group(1) in NOTAS:
                    st_back = (NOTAS.index(normaliza(ro.group(1))) - NOTAS.index(normaliza(ra.group(1)))) % 12
                    if st_back > 6: st_back -= 12
                    cifra = transpoe_cifra(cifra, st_back, bemol=bemol)
                    tabela = transpoe_tabela(tabela, st_back, bemol=bemol)
            else:
                novo_tom = tom_apos_st(row['tom'], st)
                bemol = usar_bemol(novo_tom)
                cifra = transpoe_cifra(cifra, st, bemol=bemol)
                tabela = transpoe_tabela(tabela, st, bemol=bemol)

            cur.execute(
                "UPDATE musicas SET tom=%s, cifra_json=%s, tabela_json=%s, atualizado_em=%s WHERE id=%s",
                (novo_tom, json.dumps(cifra, ensure_ascii=False),
                 json.dumps(tabela, ensure_ascii=False), now_iso(), mid)
            )
        conn.commit()
    return jsonify({'ok': True, 'novo_tom': novo_tom})

# ─── Importar via Link (Gemini API) ───────────────────────────────────────────
# Preferência de modelos — o primeiro disponível e com cota será usado
GEMINI_PREFERRED = [
    # 500 RPD — melhor para free tier
    'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview',
    # 20 RPD
    'gemini-3.0-flash', 'gemini-3-flash',
    'gemini-2.5-flash-lite', 'gemini-2.5-flash-lite-preview',
    'gemini-2.5-flash', 'gemini-2.5-flash-preview',
    # fallbacks
    'gemini-2.0-flash', 'gemini-2.0-flash-lite',
    'gemini-1.5-flash', 'gemini-1.5-flash-8b',
]

# Erros em que vale tentar outro modelo: sem cota, sobrecarregado ou inexistente
GEMINI_INDISPONIVEL = ('429', '503', '404', 'quota', 'exhausted', 'unavailable', 'not found')

_gemini_models_cache = None  # descobertos uma vez por processo
_gemini_client = None

def get_gemini_client():
    global _gemini_client
    if _gemini_client is None:
        _gemini_client = genai.Client(api_key=os.environ.get("GEMINI_API_KEY"))
    return _gemini_client

def get_gemini_models():
    global _gemini_models_cache
    if _gemini_models_cache is None:
        try:
            available = {
                m.name.replace('models/', '')
                for m in get_gemini_client().models.list()
                if 'generateContent' in (m.supported_actions or [])
            }
            # mantém a ordem de preferência, filtrando pelos disponíveis
            _gemini_models_cache = [m for m in GEMINI_PREFERRED if m in available]
            if not _gemini_models_cache:
                _gemini_models_cache = list(available) or GEMINI_PREFERRED  # usa qualquer um
            print(f"Modelos Gemini disponíveis (em ordem): {_gemini_models_cache}")
        except Exception as e:
            print(f"Erro ao listar modelos Gemini: {e}")
            _gemini_models_cache = GEMINI_PREFERRED  # tenta a lista padrão
    return _gemini_models_cache

def call_gemini(prompt, use_search=False):
    """Tenta cada modelo disponível em ordem de preferência, com fallback em 429/503/404 ou resposta vazia.
    Se use_search=True, tenta ativar Grounding com Google Search para buscar dados reais na web."""
    client = get_gemini_client()
    busca = genai_types.GenerateContentConfig(tools=[genai_types.Tool(google_search=genai_types.GoogleSearch())])
    last_err = None
    for model_name in get_gemini_models():
        try:
            if use_search:
                try:
                    texto = client.models.generate_content(model=model_name, contents=prompt, config=busca).text
                    if texto:
                        print(f"Modelo usado com Google Search: {model_name}")
                        return texto
                except Exception as tool_err:
                    print(f"Aviso: Google Search não suportado por {model_name} ({tool_err}), tentando sem search...")
            texto = client.models.generate_content(model=model_name, contents=prompt).text
            if texto:
                print(f"Modelo usado: {model_name}")
                return texto
            print(f"Modelo {model_name} devolveu resposta vazia, tentando próximo...")
            last_err = ValueError('A IA devolveu uma resposta vazia. Tente novamente.')
        except Exception as e:
            err_str = str(e).lower()
            if any(x in err_str for x in GEMINI_INDISPONIVEL):
                print(f"Modelo {model_name} indisponível ({err_str[:80]}), tentando próximo...")
                last_err = e
                continue
            raise
    raise last_err

def extrair_prompt_youtube(url):
    """Consulta o microserviço BTC ou metadados oEmbed e monta o prompt do Gemini para YouTube."""
    chord_detector_url = os.environ.get("CHORD_DETECTOR_URL")
    audio_data = None

    if chord_detector_url:
        try:
            print(f"Chamando microserviço BTC em {chord_detector_url}...")
            resp = requests.post(
                f"{chord_detector_url.rstrip('/')}/predict_youtube",
                json={"url": url},
                timeout=120
            )
            if resp.ok:
                audio_data = resp.json()
                print("Acordes detectados pelo microserviço BTC com sucesso!")
            else:
                print(f"Microserviço BTC retornou status {resp.status_code}: {resp.text[:200]}")
        except Exception as e:
            print(f"Aviso: Não foi possível conectar ao microserviço BTC ({e}).")

    if audio_data and audio_data.get("ok"):
        titulo = audio_data.get("titulo", "Música do YouTube")
        artista = audio_data.get("artista", "Artista")
        tom_est = audio_data.get("tom_estimado", "C")
        acordes_usados = audio_data.get("acordes_usados", [])
        timeline = audio_data.get("timeline", [])
        linhas_timeline = [f"{item['inicio']}s a {item['fim']}s: {item['acorde']}" for item in timeline[:80]]
        texto_timeline = "\n".join(linhas_timeline)

        return f"""Você é especialista em harmonia e cifras brasileiras para cavaquinho.
O modelo de áudio neural BTC analisou a gravação do YouTube '{titulo}' ({artista}) e detectou a seguinte sequência temporal de acordes REAIS tocados na gravação:

ACORDES REAIS DETECTADOS NO ÁUDIO:
{texto_timeline}

Tom estimado da gravação: {tom_est}
Acordes utilizados: {', '.join(acordes_usados)}

Com base nesses acordes reais tocados na gravação, estruture a música completa para cavaquinho no formato JSON do Sol Maior:
1. Em 'cifra_tradicional': pesquise a letra real oficial em português da música e sincronize os acordes detectados acima das respectivas frases da letra.
2. Em 'tabela': monte a grade de 4 colunas com a sequência harmônica por compassos (estilo Victor Cazzoli), separando em seções (Intro, Verso, Refrão, etc.).
3. Em 'tom': defina o tom principal ({tom_est} ou o tom correto correspondente).

ESTRUTURA DO JSON:
{{
  "titulo": "{titulo}",
  "artista": "{artista}",
  "tom": "{tom_est}",
  "cifra_tradicional": [
    {{"secao": "Intro", "acordes": "Am G C D", "letra": ""}},
    {{"secao": "Verso 1", "acordes": "Am    G", "letra": "Linha da letra aqui"}},
    {{"secao": "", "acordes": "C     D", "letra": "Próxima linha"}}
  ],
  "tabela": [
    {{
      "nome_secao": "Intro / Verso",
      "grid": [
        ["Am", "%", "G", "C"],
        ["F", "G", "%", "Am"]
      ]
    }}
  ]
}}
Retorne SOMENTE o JSON válido, sem markdown e sem texto adicional."""

    # Fallback caso o microserviço BTC ainda não esteja configurado
    # Limpa parâmetros como ?list=... para extrair os dados limpos do vídeo
    video_id_match = re.search(r'(?:v=|youtu\.be/|shorts/)([a-zA-Z0-9_-]{11})', url)
    video_id = video_id_match.group(1) if video_id_match else None
    clean_url = f"https://www.youtube.com/watch?v={video_id}" if video_id else url

    titulo = "Música do YouTube"
    artista = "Artista"
    try:
        r = requests.get(f"https://www.youtube.com/oembed?url={requests.utils.quote(clean_url)}&format=json", timeout=10)
        if r.ok:
            d = r.json()
            titulo = d.get("title", titulo)
            artista = d.get("author_name", artista)
            print(f"Metadados YouTube obtidos: '{titulo}' por '{artista}'")
    except Exception as e:
        print(f"Erro no oEmbed do YouTube: {e}")

    return f"""Você é um pesquisador e arranjador musical especialista em música brasileira e cavaquinho.
O usuário quer a cifra para cavaquinho da seguinte música do YouTube:
URL: {clean_url}
Título do vídeo: {titulo}
Artista / Canal: {artista}

REGRAS OBRIGATÓRIAS DE LETRA E HARMÔNIA:
1. LETRA REAL E COMPLETA: Use a letra REAL oficial gravada por este artista e composta pelos autores.
   - NUNCA invente versos, rimas falsas ou repetições genéricas.
2. CIFRA DE CAVAQUINHO: Coloque os acordes reais correspondentes para cavaquinho (com passagens harmônicas, dominantes secundários e preparações típicas do forró/samba).
3. GRADE DE COMPASSOS: Monte a 'tabela' de 4 colunas com a sequência dos compassos (estilo Victor Cazzoli), '%' indica repetição do acorde anterior.

ESTRUTURA DO JSON:
{{
  "titulo": "{titulo.split('-')[0].strip() if '-' in titulo else titulo}",
  "artista": "{artista}",
  "tom": "Tom da música (ex: Am, G, Dm)",
  "cifra_tradicional": [
    {{"secao": "Intro", "acordes": "Am G C D", "letra": ""}},
    {{"secao": "Verso 1", "acordes": "Am    G", "letra": "Linha da letra real oficial aqui"}},
    {{"secao": "", "acordes": "C     D", "letra": "Próxima linha da letra real"}}
  ],
  "tabela": [
    {{
      "nome_secao": "Intro / Verso",
      "grid": [
        ["Am", "%", "G", "C"],
        ["F", "G", "%", "Am"]
      ]
    }}
  ]
}}
Retorne SOMENTE o JSON válido, sem texto explicativo e sem markdown."""

@app.route('/api/musicas/importar', methods=['POST'])
@admin_required
def importar_musica():
    url = (request.json or {}).get('url', '').strip()
    substituir = (request.json or {}).get('substituir', False)
    if not url or not validar_url_externa(url):
        return jsonify({'erro': 'URL inválida. Use um endereço público http:// ou https://.'}), 400

    # Verifica duplicata por URL antes de chamar a IA
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, titulo, artista FROM musicas WHERE url_origem = %s", (url,))
            existente = cur.fetchone()

    if existente and not substituir:
        return jsonify({'duplicada': True, 'id': existente['id'],
                        'titulo': existente['titulo'], 'artista': existente['artista']})

    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        return jsonify({'erro': 'Chave GEMINI_API_KEY não configurada'}), 400

    is_yt = bool(re.search(r'(youtube\.com/(watch\?v=|shorts/)|youtu\.be/)', url.lower()))
    if is_yt:
        prompt = extrair_prompt_youtube(url)
    else:
        try:
            conteudo_web = get_web_content(url)
        except ProxyFetchError as e:
            print(f"ProxyFetchError ao buscar {url}: {e.status_code}")
            if e.status_code in (429, 503):
                return jsonify({'erro': f'O proxy de leitura (Jina Reader) está temporariamente sobrecarregado (HTTP {e.status_code}). Aguarde alguns segundos e tente de novo, ou configure JINA_API_KEY pra ter limite maior.'}), 429
            return jsonify({'erro': f'O proxy de leitura falhou (HTTP {e.status_code}). Tente novamente.'}), 502
        except requests.HTTPError as e:
            sc = e.response.status_code if e.response is not None else '?'
            print(f"HTTPError ao buscar {url}: {sc}")
            return jsonify({'erro': f'O site bloqueou a requisição (HTTP {sc}). Cifra Club costuma bloquear IPs de servidores cloud; tente rodar localmente ou adicione manualmente.'}), 400
        except requests.RequestException as e:
            print(f"RequestException ao buscar {url}: {e}")
            return jsonify({'erro': f'Falha de rede ao acessar a URL: {e}'}), 400
        except Exception as e:
            print(f"Erro inesperado ao buscar {url}: {e}")
            return jsonify({'erro': f'Erro inesperado: {e}'}), 500

        if not conteudo_web:
            return jsonify({'erro': 'Página carregou mas não foi possível extrair conteúdo dela.'}), 400

        print(f"Conteúdo extraído ({len(conteudo_web)} chars): {conteudo_web[:300]}")

        prompt = f"""Você é especialista em cifras musicais brasileiras para cavaquinho.
Extraia os dados da música do CONTEÚDO abaixo e retorne SOMENTE um JSON válido, sem markdown, sem texto extra.

URL: {url}

CONTEÚDO DA PÁGINA:
---
{conteudo_web}
---

ESTRUTURA DO JSON:

{{
  "titulo": "Nome da música",
  "artista": "Nome do artista",
  "tom": "Tom original (ex: Am, G, C#m)",
  "cifra_tradicional": [
    {{"secao": "Intro", "acordes": "Am G C D", "letra": ""}},
    {{"secao": "Verso 1", "acordes": "Am    G", "letra": "Linha de letra aqui"}},
    {{"secao": "", "acordes": "C     D", "letra": "Próxima linha de letra"}},
    {{"secao": "Refrão", "acordes": "F  G  Am  E", "letra": "Letra do refrão"}}
  ],
  "tabela": [
    {{
      "nome_secao": "Intro / Verso",
      "grid": [
        ["Am", "%", "G", "C"],
        ["F", "G", "%", "Am"]
      ]
    }}
  ]
}}

REGRAS IMPORTANTES:
- cifra_tradicional: cada objeto é UMA linha. "acordes" fica acima da "letra" correspondente.
- Se uma linha tem só acordes sem letra (ex: intro instrumental), "letra" fica "".
- Se uma linha tem só letra sem acordes, "acordes" fica "".
- Inclua todas as seções presentes: Intro, Verso, Pré-Refrão, Refrão, Ponte, Solo, Outro, Final.
- "secao" só é preenchido na PRIMEIRA linha de cada seção nova; demais linhas da mesma seção ficam "".
- tabela: 4 colunas, cada célula é 1 compasso (ou meio, dependendo do andamento). "%" = repetir acorde anterior.
- Na tabela inclua todas as seções distintas com seus respectivos grids.
- tom: use notação padrão (C, Dm, G#m, Bb, etc.)."""

    try:
        raw_text = call_gemini(prompt, use_search=is_yt).strip()
        # Extrai bloco JSON se estiver dentro de markdown ```json ... ```
        match_block = re.search(r'```(?:json)?\s*([\s\S]*?)\s*```', raw_text)
        text = match_block.group(1).strip() if match_block else raw_text

        # Fallback: extrai do primeiro '{' até o último '}'
        if not text.startswith('{') and '{' in text and '}' in text:
            text = text[text.find('{'):text.rfind('}')+1]

        try:
            dados = json.loads(text)
        except json.JSONDecodeError:
            print(f"JSON inválido recebido do Gemini: {raw_text[:500]}")
            return jsonify({'erro': 'A IA retornou um formato inválido. Tente novamente ou adicione a cifra manualmente.'}), 500

        # Valida campos obrigatórios
        titulo = limpar_texto(dados.get('titulo')).strip() or 'Sem título'
        artista = limpar_texto(dados.get('artista')).strip() or 'Desconhecido'
        tom = dados.get('tom', 'C').strip() or 'C'
        cifra = limpar_cifra(dados.get('cifra_tradicional', []))
        tabela = limpar_tabela(dados.get('tabela', []))

        if not cifra and not tabela:
            return jsonify({'erro': 'A IA não conseguiu extrair a cifra desta página. Tente outra URL ou adicione manualmente.'}), 400

        n = now_iso()
        with get_db() as conn:
            with conn.cursor() as cur:
                if existente and substituir:
                    mid = existente['id']
                    cur.execute("""
                        UPDATE musicas SET titulo=%s, artista=%s, tom=%s, tom_original=%s,
                            cifra_json=%s, tabela_json=%s, url_origem=%s, atualizado_em=%s
                        WHERE id=%s""",
                        (titulo, artista, tom, tom,
                         json.dumps(cifra, ensure_ascii=False),
                         json.dumps(tabela, ensure_ascii=False),
                         url, n, mid))
                else:
                    mid = gen_id()
                    cur.execute(
                        """INSERT INTO musicas (id, titulo, artista, tom, tom_original, cifra_json, tabela_json, url_origem, criado_em, atualizado_em)
                           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                        (mid, titulo, artista, tom, tom,
                         json.dumps(cifra, ensure_ascii=False),
                         json.dumps(tabela, ensure_ascii=False),
                         url, n, n))
            conn.commit()
        return jsonify({'ok': True, 'id': mid, 'titulo': titulo})
    except Exception as e:
        print(f"Erro na importação: {e}")
        if any(x in str(e).lower() for x in GEMINI_INDISPONIVEL):
            return jsonify({'erro': 'Os modelos de IA estão sobrecarregados ou sem cota agora. Aguarde um pouco e tente de novo.'}), 503
        raise

# ─── Importar PDF (Moises.ai) ─────────────────────────────────────────────────
@app.route('/api/musicas/importar-pdf', methods=['POST'])
@admin_required
def importar_pdf():
    conteudo = (request.json or {}).get('conteudo', '')
    if not conteudo:
        return jsonify({'erro': 'Nenhum arquivo enviado'}), 400
    try:
        dados = base64.b64decode(conteudo.split(',')[-1])
    except Exception:
        return jsonify({'erro': 'Arquivo inválido'}), 400
    if not dados.startswith(b'%PDF'):
        return jsonify({'erro': 'O arquivo não é um PDF'}), 400
    try:
        musica = parse_moises_pdf(dados)
    except Exception as e:
        print(f"Erro lendo PDF: {e}")
        return jsonify({'erro': f'Não foi possível ler o PDF: {e}'}), 400
    if not musica['cifra_tradicional']:
        return jsonify({'erro': 'Nenhuma cifra encontrada no PDF. Ele foi gerado pelo Moises?'}), 400
    return jsonify(musica)

# ─── Rotas: Repertórios ────────────────────────────────────────────────────────
@app.route('/api/repertorios', methods=['GET'])
def listar_repertorios():
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM repertorios ORDER BY nome")
            reps = cur.fetchall()
            cur.execute("""
                SELECT rm.repertorio_id, m.id, m.titulo, m.artista, m.tom, m.bpm, m.duracao_min, rm.posicao
                FROM repertorio_musicas rm
                JOIN musicas m ON m.id = rm.musica_id
                ORDER BY rm.repertorio_id, rm.posicao
            """)
            por_rep = {}
            for row in cur.fetchall():
                m = dict(row)
                rid = m.pop('repertorio_id')
                por_rep.setdefault(rid, []).append(m)
            result = []
            for r in reps:
                d = dict(r)
                d['musicas'] = por_rep.get(r['id'], [])
                result.append(d)
            return jsonify(result)

@app.route('/api/repertorios', methods=['POST'])
@admin_required
def criar_repertorio():
    d = request.json
    rid = d.get('id') or gen_id()
    n = now_iso()
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO repertorios (id, nome, criado_em, atualizado_em) VALUES (%s,%s,%s,%s)",
                (rid, d['nome'], n, n)
            )
        conn.commit()
    return jsonify({'id': rid, 'ok': True})

@app.route('/api/repertorios/<rid>', methods=['PUT'])
@admin_required
def atualizar_repertorio(rid):
    d = request.json
    with get_db() as conn:
        with conn.cursor() as cur:
            if 'nome' in d:
                cur.execute("UPDATE repertorios SET nome=%s, atualizado_em=%s WHERE id=%s",
                             (limpar_texto(d['nome']).strip(), now_iso(), rid))
            if 'musicas' in d:
                if not isinstance(d['musicas'], list):
                    return jsonify({'erro': 'Lista de músicas inválida'}), 400
                cur.execute("SELECT musica_id FROM repertorio_musicas WHERE repertorio_id=%s", (rid,))
                atuais = {r['musica_id'] for r in cur.fetchall()}
                cur.execute("SELECT id FROM musicas")
                existentes = {r['id'] for r in cur.fetchall()}
                novas = [m for m in dict.fromkeys(d['musicas']) if m in existentes]
                # Pela tela sai uma música por vez; perder várias de uma vez só ganha uma cópia antes
                if len(atuais - set(novas)) >= 2:
                    salvar_backup(cur, 'antes de reduzir repertório')
                cur.execute("DELETE FROM repertorio_musicas WHERE repertorio_id=%s", (rid,))
                cur.execute("UPDATE repertorios SET atualizado_em=%s WHERE id=%s", (now_iso(), rid))
                for i, mid in enumerate(novas):
                    cur.execute(
                        """INSERT INTO repertorio_musicas (repertorio_id, musica_id, posicao)
                           VALUES (%s,%s,%s)
                           ON CONFLICT (repertorio_id, musica_id) DO UPDATE SET posicao = EXCLUDED.posicao""",
                        (rid, mid, i)
                    )
        conn.commit()
    return jsonify({'ok': True})

@app.route('/api/repertorios/<rid>', methods=['DELETE'])
@admin_required
def deletar_repertorio(rid):
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM repertorio_musicas WHERE repertorio_id=%s", (rid,))
            cur.execute("DELETE FROM repertorios WHERE id=%s", (rid,))
        conn.commit()
    return jsonify({'ok': True})


@app.route('/api/repertorios/<rid>/duplicar', methods=['POST'])
@admin_required
def duplicar_repertorio(rid):
    d = request.json or {}
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM repertorios WHERE id=%s", (rid,))
            orig = cur.fetchone()
            if not orig:
                return jsonify({'erro': 'Não encontrado'}), 404
            novo_id = d.get('id') or gen_id()
            novo_nome = limpar_texto(d.get('nome') or f"{orig['nome']} (cópia)").strip()
            n = now_iso()
            cur.execute(
                "INSERT INTO repertorios (id, nome, criado_em, atualizado_em) VALUES (%s,%s,%s,%s)",
                (novo_id, novo_nome, n, n)
            )
            cur.execute("""
                INSERT INTO repertorio_musicas (repertorio_id, musica_id, posicao)
                SELECT %s, musica_id, posicao FROM repertorio_musicas WHERE repertorio_id=%s
                ORDER BY posicao
            """, (novo_id, rid))
        conn.commit()
    return jsonify({'ok': True, 'id': novo_id, 'nome': novo_nome})

# ─── Gerar PDF ─────────────────────────────────────────────────────────────────
@app.route('/api/repertorios/<rid>/pdf', methods=['GET'])
def gerar_pdf(rid):
    modo = request.args.get('modo', 'completo')  # completo | cifra | tabela | setlist

    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM repertorios WHERE id=%s", (rid,))
            rep = cur.fetchone()
            if not rep: return jsonify({'erro': 'Não encontrado'}), 404
            cur.execute("""
                SELECT m.* FROM repertorio_musicas rm
                JOIN musicas m ON m.id = rm.musica_id
                WHERE rm.repertorio_id = %s
                ORDER BY rm.posicao
            """, (rid,))
            musicas_rows = cur.fetchall()

    musicas = []
    for row in musicas_rows:
        m = dict(row)
        m['cifra_tradicional'] = json.loads(m['cifra_json'])
        m['tabela'] = json.loads(m['tabela_json'])
        musicas.append(m)

    buf, nome_arquivo = gerar_pdf_repertorio(rep, musicas, modo=modo)
    return send_file(buf, as_attachment=True, download_name=nome_arquivo, mimetype='application/pdf')

# ─── PDF de música individual ─────────────────────────────────────────────────
@app.route('/api/musicas/<mid>/pdf', methods=['GET'])
def pdf_musica(mid):
    modo = request.args.get('modo', 'completo')
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM musicas WHERE id=%s", (mid,))
            row = cur.fetchone()
            if not row: return jsonify({'erro': 'Não encontrada'}), 404
    m = dict(row)
    m['cifra_tradicional'] = json.loads(m['cifra_json'])
    m['tabela'] = json.loads(m['tabela_json'])

    buf, nome_arquivo = gerar_pdf_musica(m, modo=modo)
    return send_file(buf, as_attachment=True, download_name=nome_arquivo, mimetype='application/pdf')

# ─── Stats ─────────────────────────────────────────────────────────────────────
@app.route('/api/stats', methods=['GET'])
def get_stats():
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT COUNT(*) AS total,
                       COALESCE(SUM(CASE WHEN favorito THEN 1 ELSE 0 END), 0) AS favoritas,
                       COALESCE(SUM(duracao_min), 0) AS duracao
                FROM musicas
            """)
            resumo = cur.fetchone()
            cur.execute("SELECT COUNT(*) as total FROM repertorios")
            total_reps = cur.fetchone()['total']
            cur.execute("SELECT artista, COUNT(*) as n FROM musicas GROUP BY artista ORDER BY n DESC LIMIT 5")
            top_artistas = [dict(r) for r in cur.fetchall()]
            cur.execute("SELECT tom, COUNT(*) as n FROM musicas GROUP BY tom ORDER BY n DESC LIMIT 8")
            por_tom = [dict(r) for r in cur.fetchall()]
            cur.execute("SELECT tags FROM musicas WHERE tags IS NOT NULL AND tags != '[]'")
            tag_count = {}
            for row in cur.fetchall():
                for t in json.loads(row['tags'] or '[]'):
                    tag_count[t] = tag_count.get(t, 0) + 1
            top_tags = sorted(tag_count.items(), key=lambda x: -x[1])[:10]
    return jsonify({
        'total_musicas': resumo['total'],
        'total_favoritas': int(resumo['favoritas'] or 0),
        'total_repertorios': total_reps,
        'top_artistas': top_artistas,
        'por_tom': por_tom,
        'top_tags': [{'tag': t, 'n': n} for t, n in top_tags],
        'duracao_total_min': float(resumo['duracao'] or 0),
    })

# ─── Backup export / import ────────────────────────────────────────────────────
def montar_backup(cur):
    cur.execute("SELECT * FROM musicas ORDER BY titulo")
    musicas = []
    for row in cur.fetchall():
        m = dict(row)
        m['cifra_tradicional'] = json.loads(m['cifra_json'])
        m['tabela'] = json.loads(m['tabela_json'])
        m['tags'] = json.loads(m.get('tags') or '[]')
        musicas.append(m)
    cur.execute("SELECT * FROM repertorios ORDER BY nome")
    reps_rows = cur.fetchall()
    cur.execute("SELECT repertorio_id, musica_id FROM repertorio_musicas ORDER BY repertorio_id, posicao")
    por_rep = {}
    for row in cur.fetchall():
        por_rep.setdefault(row['repertorio_id'], []).append(row['musica_id'])
    reps = [{**dict(r), 'musicas_ids': por_rep.get(r['id'], [])} for r in reps_rows]
    return {'musicas': musicas, 'repertorios': reps, 'exportado_em': now_iso()}

BACKUPS_MANTIDOS = 15

def salvar_backup(cur, motivo):
    dados = montar_backup(cur)
    cur.execute("INSERT INTO backups (id, criado_em, motivo, musicas, dados) VALUES (%s,%s,%s,%s,%s)",
                (gen_id(), now_iso(), motivo, len(dados['musicas']), json.dumps(dados, ensure_ascii=False)))
    cur.execute("DELETE FROM backups WHERE id NOT IN (SELECT id FROM backups ORDER BY criado_em DESC LIMIT %s)",
                (BACKUPS_MANTIDOS,))

def arquivo_backup(dados, nome='backup_solmaior.json'):
    buf = io.BytesIO(json.dumps(dados, ensure_ascii=False, indent=2).encode('utf-8'))
    return send_file(buf, as_attachment=True, download_name=nome, mimetype='application/json')

@app.route('/api/biblioteca/export', methods=['GET'])
def exportar_biblioteca():
    with get_db() as conn:
        with conn.cursor() as cur:
            dados = montar_backup(cur)
    return arquivo_backup(dados)

def campo_backup(m, campo, campo_json):
    # Backups do cache offline trazem os campos como string JSON (cifra_json, tabela_json)
    v = m.get(campo)
    if v is None: v = m.get(campo_json)
    if isinstance(v, str):
        try: v = json.loads(v or '[]')
        except ValueError: v = []
    return v or []

def restaurar_dados(cur, data):
    # Insere o que falta e preenche cifra/grade vazias; nunca sobrescreve edições
    musicas = data.get('musicas', [])
    reps    = data.get('repertorios', [])
    n = now_iso()
    imported, skipped, restored = 0, 0, 0
    novas = set()
    for m in musicas:
        cifra  = limpar_cifra(campo_backup(m, 'cifra_tradicional', 'cifra_json'))
        tabela = limpar_tabela(campo_backup(m, 'tabela', 'tabela_json'))
        tags   = campo_backup(m, 'tags', 'tags')
        cur.execute("SELECT cifra_json, tabela_json FROM musicas WHERE id=%s", (m['id'],))
        row = cur.fetchone()
        if row:
            # Preenche só o que está vazio no banco; nunca sobrescreve edições
            sets = {}
            if cifra and not json.loads(row['cifra_json'] or '[]'):
                sets['cifra_json'] = json.dumps(cifra, ensure_ascii=False)
            if tabela and not json.loads(row['tabela_json'] or '[]'):
                sets['tabela_json'] = json.dumps(tabela, ensure_ascii=False)
            if sets:
                cur.execute(
                    f"UPDATE musicas SET {', '.join(f'{k}=%s' for k in sets)}, atualizado_em=%s WHERE id=%s",
                    (*sets.values(), n, m['id']))
                restored += 1
            else:
                skipped += 1
            continue
        cur.execute("""INSERT INTO musicas
            (id,titulo,artista,tom,tom_original,cifra_json,tabela_json,url_origem,
             favorito,tags,bpm,duracao_min,notas,criado_em,atualizado_em)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (m['id'], limpar_texto(m['titulo']).strip(), limpar_texto(m['artista']).strip(), m.get('tom','C'), m.get('tom_original') or m.get('tom','C'),
             json.dumps(cifra, ensure_ascii=False),
             json.dumps(tabela, ensure_ascii=False),
             m.get('url_origem'), m.get('favorito', False),
             json.dumps(tags, ensure_ascii=False),
             m.get('bpm'), m.get('duracao_min'), m.get('notas',''),
             m.get('criado_em', n), m.get('atualizado_em', n)))
        imported += 1
        novas.add(m['id'])
    reps_restaurados = 0
    for r in reps:
        cur.execute("SELECT id FROM repertorios WHERE id=%s", (r['id'],))
        so_novas = False
        if cur.fetchone():
            # Repertório existente: preenche se estiver vazio; senão só devolve as músicas recuperadas agora
            cur.execute("SELECT COUNT(*) AS n FROM repertorio_musicas WHERE repertorio_id=%s", (r['id'],))
            so_novas = cur.fetchone()['n'] > 0
            if not so_novas: reps_restaurados += 1
        else:
            cur.execute("INSERT INTO repertorios (id,nome,criado_em,atualizado_em) VALUES (%s,%s,%s,%s)",
                        (r['id'], r['nome'], r.get('criado_em', n), r.get('atualizado_em', n)))
        ids = r.get('musicas_ids') or [
            x['id'] for x in sorted(r.get('musicas', []), key=lambda x: x.get('posicao', 0))]
        for i, mid in enumerate(ids):
            if so_novas and mid not in novas: continue
            cur.execute("SELECT id FROM musicas WHERE id=%s", (mid,))
            if cur.fetchone():
                cur.execute("""INSERT INTO repertorio_musicas (repertorio_id,musica_id,posicao)
                    VALUES (%s,%s,%s) ON CONFLICT DO NOTHING""", (r['id'], mid, i))
    return {'importadas': imported, 'restauradas': restored, 'puladas': skipped, 'repertorios_restaurados': reps_restaurados}

@app.route('/api/biblioteca/import', methods=['POST'])
@admin_required
def importar_biblioteca():
    try:
        with get_db() as conn:
            with conn.cursor() as cur:
                res = restaurar_dados(cur, request.json)
            conn.commit()
        return jsonify({'ok': True, **res})
    except Exception as e:
        return jsonify({'erro': str(e)}), 400

@app.route('/api/backups', methods=['GET'])
def listar_backups():
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, criado_em, motivo, musicas FROM backups ORDER BY criado_em DESC")
            return jsonify(cur.fetchall())

@app.route('/api/backups', methods=['POST'])
@admin_required
def criar_backup():
    with get_db() as conn:
        with conn.cursor() as cur:
            salvar_backup(cur, 'manual')
        conn.commit()
    return jsonify({'ok': True})

@app.route('/api/backups/<bid>', methods=['GET'])
def baixar_backup(bid):
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT criado_em, dados FROM backups WHERE id=%s", (bid,))
            row = cur.fetchone()
    if not row: return jsonify({'erro': 'Backup não encontrado'}), 404
    return arquivo_backup(json.loads(row['dados']), f"backup_solmaior_{row['criado_em'][:10]}.json")

@app.route('/api/backups/<bid>/restaurar', methods=['POST'])
@admin_required
def restaurar_backup(bid):
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT dados FROM backups WHERE id=%s", (bid,))
            row = cur.fetchone()
            if not row: return jsonify({'erro': 'Backup não encontrado'}), 404
            res = restaurar_dados(cur, json.loads(row['dados']))
        conn.commit()
    return jsonify({'ok': True, **res})

@app.route('/api/biblioteca/limpar', methods=['POST'])
@admin_required
def limpar_biblioteca():
    simular = bool((request.json or {}).get('simular'))
    alteradas = []
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, titulo, artista, cifra_json, tabela_json FROM musicas")
            rows = cur.fetchall()
            for r in rows:
                novo = {
                    'titulo': limpar_texto(r['titulo']).strip(),
                    'artista': limpar_texto(r['artista']).strip(),
                    'cifra_json': json.dumps(limpar_cifra(json.loads(r['cifra_json'] or '[]')), ensure_ascii=False),
                    'tabela_json': json.dumps(limpar_tabela(json.loads(r['tabela_json'] or '[]')), ensure_ascii=False),
                }
                mudou = {k: v for k, v in novo.items()
                         if (json.loads(v) != json.loads(r[k] or '[]') if k.endswith('_json') else v != r[k])}
                if not mudou: continue
                alteradas.append(novo['titulo'])
                if not simular and len(alteradas) == 1:
                    salvar_backup(cur, 'antes da limpeza')
                if not simular:
                    cur.execute(
                        f"UPDATE musicas SET {', '.join(f'{k}=%s' for k in mudou)}, atualizado_em=%s WHERE id=%s",
                        (*mudou.values(), now_iso(), r['id']))
        if not simular: conn.commit()
    return jsonify({'ok': True, 'total': len(rows), 'alteradas': len(alteradas), 'titulos': sorted(alteradas)})

# ─── QR Code do repertório ─────────────────────────────────────────────────────
@app.route('/api/repertorios/<rid>/qrcode', methods=['GET'])
def qrcode_repertorio(rid):
    with get_db() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT nome FROM repertorios WHERE id=%s", (rid,))
            rep = cur.fetchone()
            if not rep: return jsonify({'erro': 'Não encontrado'}), 404
            cur.execute("""SELECT m.titulo, m.artista, m.tom FROM repertorio_musicas rm
                JOIN musicas m ON m.id=rm.musica_id WHERE rm.repertorio_id=%s ORDER BY rm.posicao""", (rid,))
            musicas = cur.fetchall()
    linhas = [rep['nome'].upper(), '─' * 30]
    for i, m in enumerate(musicas, 1):
        linhas.append(f"{i:02d}. {m['titulo']} ({m['tom']})")
        linhas.append(f"    {m['artista']}")
    texto = '\n'.join(linhas)
    import qrcode as qr_lib
    qr = qr_lib.QRCode(version=None, error_correction=qr_lib.constants.ERROR_CORRECT_M, box_size=8, border=3)
    qr.add_data(texto); qr.make(fit=True)
    img = qr.make_image(fill_color='#1a1815', back_color='#fbf8f1')
    buf = io.BytesIO(); img.save(buf, format='PNG'); buf.seek(0)
    return send_file(buf, mimetype='image/png')

# ─── Health check & keep-alive ────────────────────────────────────────────────
@app.route('/health')
def health():
    try:
        with get_db() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
                # O cron diário do Vercel chama esta rota: aproveita para guardar o backup do dia
                cur.execute("SELECT MAX(criado_em) AS ultimo FROM backups WHERE motivo='diário'")
                ultimo = cur.fetchone()['ultimo']
                if not ultimo or ultimo < (agora_utc() - timedelta(hours=20)).isoformat():
                    salvar_backup(cur, 'diário')
            conn.commit()
        return jsonify({"status": "ok"}), 200
    except Exception as e:
        return jsonify({"status": "error", "detail": str(e)}), 500

# ─── Inicialização automática (Vercel e outros ambientes sem start.py) ────────
try:
    init_db()
except Exception as _e:
    print(f"[init_db] aviso: {_e}")

# ──────────────────────────────────────────────────────────────────────────────
