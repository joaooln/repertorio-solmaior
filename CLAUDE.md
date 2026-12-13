# CLAUDE.md

Guia para Claude Code trabalhar neste repositório. O README é a documentação do produto — este arquivo cobre o que não é óbvio só lendo o código.

## O que é

**Repertório Sol Maior** — app web (PWA) para gerenciar cifras de cavaquinho e montar repertórios de show. Leitura aberta e escrita protegida por senha de administrador (`ADMIN_PASSWORD` via header `X-Admin-Password`). Veja README.md para a lista completa de funcionalidades.

## Arquitetura em 30 segundos

- **Backend:** `app.py` (Flask: rotas, DB, Gemini, backups, QR code), `cifra_utils.py` (normalização, limpeza, transposição com bemóis e parser Moises) e `pdf_gen.py` (PDFs ReportLab em memória via `BytesIO`).
- **Frontend:** Vanilla JS sem bundler nem framework: `static/chords.js` (acordes/transposição/parse/render), `static/cavaquinho.js` (diagramas SVG na afinação D–G–B–D) e `static/app.js` (UI, offline/sync, modo palco, pedal iOS, metrônomo Web Audio).
- **Camada offline:** `static/idb.js` é o wrapper IndexedDB; `static/sw.js` é o Service Worker (cache-first para shell, passa direto para `/api/*`). Em rede instável (erro de `fetch`), escritas também caem automaticamente na fila `pending`.
- **Banco:** PostgreSQL (Supabase). Tabelas: `musicas`, `repertorios`, `repertorio_musicas` e `backups` (cópias JSON completas da biblioteca, as 15 mais recentes; a diária é criada pelo cron em `/health`). Migrações via `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` dentro de `init_db()`.
- **IDs:** `gen_id()` retorna os 8 primeiros chars de um UUID4 — IDs curtos em todo lugar (musicas, repertorios).
- **Deploy:** Vercel (`vercel.json` aponta tudo para `app.py`) + cron diário em `/health` para keep-alive do Supabase free tier. Procfile existe para Heroku-like (`gunicorn app:app`).

## Convenções

- **Idioma:** identificadores, rotas e mensagens em **português** (`musicas`, `repertorios`, `transpor`, `criar_musica`, `cifra_tradicional`, `tom_original`). Mantenha o padrão ao adicionar código.
- **JSON em colunas TEXT:** `cifra_json`, `tabela_json`, `tags` são strings JSON serializadas. Sempre `json.dumps(..., ensure_ascii=False)` na escrita e `json.loads(...)` na leitura.
- **Datas:** `now_iso()` (UTC sem fuso, via `agora_utc()`) é a única fonte de timestamps. Sempre UTC, sempre string ISO.
- **Sem comentários óbvios.** O estilo do código é enxuto; siga o tom.
- **Testes:** `tests/` roda sem Postgres (SQLite no lugar do banco, servidor local no lugar da API do Gemini) e o CI roda a cada push. Bug corrigido em cifra, transposição, importação ou backup ganha um teste. O SQLite é mais permissivo que o Postgres: SQL específico do Postgres continua precisando de verificação no banco real.

## Coisas que mordem

- **PostgreSQL é obrigatório** mesmo em dev — não há fallback para SQLite. Sem `DATABASE_URL` o app quebra no boot (mas o `try/except` em `init_db()` no fim do arquivo só loga aviso).
- **Python 3.12 em produção** (`.python-version`): o `google-genai` atual exige 3.11+.
- **Banco só por IPv4 via pooler:** o host direto do Supabase (`db.<ref>.supabase.co`) só tem IPv6 e o Vercel não o alcança — o app ficou fora do ar por isso em nov/2026. `conectar_db()` cai sozinho para o pooler (`aws-N-<região>.pooler.supabase.com:6543`, região em `SUPABASE_REGION`, padrão `us-west-2`). O ideal é o `DATABASE_URL` do Vercel já ser o do pooler. A função roda em `pdx1` (`vercel.json`), mesma região do banco.
- **`sslmode='require'`** está hardcoded em `get_db()`. Se for usar Postgres local sem SSL, vai precisar ajustar.
- **Modelos Gemini:** `GEMINI_PREFERRED` é uma lista ordenada por preferência (free tier primeiro). `call_gemini()` usa o pacote `google-genai` e faz fallback automático em 429/503/404 ou resposta vazia. Ao adicionar modelos novos, coloque na ordem certa.
- **Toda gravação de música passa por `limpar_cifra`/`limpar_tabela`/`limpar_texto`** (NFC, sem caracteres invisíveis, acordes que vieram como letra voltam para `acordes`). Rota nova que grava cifra deve usar essas funções; `/api/biblioteca/limpar` reaplica em todo o banco.
- **Transposição:** acontece tanto no backend (`cifra_utils.py`, `/api/musicas/<id>/transpor`) quanto no frontend (`static/chords.js`, editor e palco). Ambos preservam alinhamento de colunas, usam `ACORDE_RE` / `CHORD_TOKEN_RE` (cobrindo acordes complexos como `Bm7(5-)/F`) e respeitam bemóis em tons como `F`, `Bb`, `Eb`, `Dm`, `Gm`.
- **Service Worker:** ao mudar assets do shell, **incrementar `CACHE_NAME`** em `static/sw.js` (`solmaior-shell-vN`) ou os usuários ficam com a versão antiga em cache. Todos os scripts de `templates/index.html` e ícones PNG precisam estar em `SHELL_ASSETS`.
- **Service Worker NÃO cacheia `/api/*`** — quem cuida do offline para API é o `idb.js` no app.
- **Handler global de exceção** em `app.py` (`handle_exception`) devolve JSON: `erro` é a mensagem amigável que a tela mostra, `detalhe` e o log do Vercel trazem o erro técnico. Não devolva `str(e)` em `erro`.
- **Conexão com o banco é reaproveitada** por thread em `get_db()` (abrir uma nova custa ~1s). Ela faz `rollback` ao sair: toda escrita precisa de `conn.commit()` explícito.
- **Texto do usuário na tela (`static/app.js`):** sempre `escHtml`/`escAttr`, e `jsArg()` quando vai como argumento dentro de `onclick="..."`. Estado de edição fica em variáveis (`editRep`, `editM`), nunca lido de volta do DOM — foi assim que repertórios foram gravados vazios.
- **`init_db()` roda no import** do `app.py` (final do arquivo). É necessário porque o Vercel não chama `start.py`. Em dev, `start.py` também chama.
- **Importação em lote** vem do frontend — o backend tem só `/api/musicas/importar` (uma URL por vez). O loop é JS.

## Tarefas comuns

| O que | Onde |
|-------|------|
| Adicionar coluna em `musicas` | `init_db()` em `app.py` — incluir `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` e atualizar INSERT/UPDATE/export |
| Nova rota de API | `app.py` (toda a lógica está lá; siga o padrão `RealDictCursor` + `jsonify`) |
| Mudar layout/estilo | `static/style.css` e/ou `templates/index.html` (shell estático mínimo) |
| Mudar UI dinâmica | `static/app.js` — funções `render*` e `page(nome)` |
| Mudar PDF | rotas `/api/repertorios/<id>/pdf` e `/api/musicas/<id>/pdf` em `app.py` (modos: `completo`, `cifra`, `tabela`, `setlist`) |
| Mexer no modo apresentação/palco | `openApresentacao` e `openPalcoRep` em `static/app.js` |

## Testes

```bash
pip install -r requirements-dev.txt
pytest tests/ -q
node --test tests/frontend.test.js
```

## Rodando localmente

```bash
export DATABASE_URL=postgresql://...   # obrigatório
export GEMINI_API_KEY=AIza...          # opcional (só para importação)
python start.py                         # ou: python app.py
```

`start.py` instala dependências automaticamente, pede a chave Gemini interativamente se faltar, abre o navegador em `http://localhost:5000`.
