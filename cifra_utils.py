"""Utilitários de cifras, acordes, transposição e importação de PDFs (Moises)."""
import io
import json
import re
import unicodedata

INVISIVEIS_RE = re.compile('[\u200b-\u200d\u2060\ufeff]')

ACORDE_RE = re.compile(
    r'^[A-G][#b]?(?:maj|min|dim|aug|sus|add|m|M|º|°|\+|(?<=[#b])o)?'
    r'(?:[0-9]{1,2}|M|[#b+-][0-9]{1,2}|sus[0-9]?|add[0-9]{1,2}|dim|\([^)]*\))*'
    r'(?:/[A-G][#b]?)?\.?$'
)

SECOES_PDF = {
    'INTRO': 'Intro', 'INTRODUÇÃO': 'Intro', 'VERSO': 'Verso', 'VERSE': 'Verso',
    'PRÉ-REFRÃO': 'Pré-Refrão', 'PRE-REFRÃO': 'Pré-Refrão', 'PRE-CHORUS': 'Pré-Refrão',
    'REFRÃO': 'Refrão', 'CHORUS': 'Refrão', 'PONTE': 'Ponte', 'BRIDGE': 'Ponte',
    'SOLO': 'Solo', 'INSTRUMENTAL': 'Instrumental', 'OUTRO': 'Final', 'FINAL': 'Final',
}

LIXO_TITULO_RE = re.compile(
    r'\s*[\(\[][^)\]]*(oficial|official|clipe|lyric|v[ií]deo|[áa]udio|visualizer|ao vivo|live|\bhd\b|4k)[^)\]]*[\)\]]',
    re.I
)

NOTAS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
NOTAS_BEMOL = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
ENHAR = {'Db': 'C#', 'Eb': 'D#', 'Fb': 'E', 'Gb': 'F#', 'Ab': 'G#', 'Bb': 'A#', 'Cb': 'B'}
TONS_BEMOL = {'F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb', 'Dm', 'Gm', 'Cm', 'Fm', 'Bbm', 'Ebm'}
MAIORES_BEMOL = {'A#': 'Bb', 'D#': 'Eb', 'G#': 'Ab'}


def remove_acentos(texto):
    if not texto:
        return ''
    return ''.join(c for c in unicodedata.normalize('NFD', str(texto)) if unicodedata.category(c) != 'Mn')


def sanitizar_pdf(texto):
    if not texto:
        return ''
    s = unicodedata.normalize('NFC', str(texto))
    for orig, sub in (
        ('♭', 'b'), ('♯', '#'), ('–', '-'), ('—', '-'), ('─', '-'),
        ('…', '...'), ('“', '"'), ('”', '"'), ('‘', "'"), ('’', "'"),
        ('×', 'x'), ('•', '-'),
    ):
        s = s.replace(orig, sub)
    # Helvetica (WinAnsi/Latin-1) desenha quadradinhos em caracteres fora do bloco Latin-1
    return s.encode('latin-1', errors='ignore').decode('latin-1')


def pdf_txt(texto):
    return sanitizar_pdf(texto).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def limpar_texto(s):
    s = unicodedata.normalize('NFC', str(s or ''))
    return INVISIVEIS_RE.sub('', s).replace('\u00a0', ' ').replace('\t', '    ').replace('\r', '')


def lista_json(v):
    if isinstance(v, str):
        try:
            v = json.loads(v or '[]')
        except ValueError:
            return []
    return v if isinstance(v, list) else []


def eh_linha_acordes(t):
    tokens = t.split()
    return bool(tokens) and all(
        ACORDE_RE.match(tk) or tk in ('|', '%', '-') or re.match(r'^\(?(?:x\d+|\d+x)\)?$', tk, re.I)
        for tk in tokens
    )


def limpar_cifra(cifra):
    # Normaliza texto e devolve linhas de acordes salvas como letra para o campo acordes
    res, secao = [], ''
    for l in lista_json(cifra):
        if not isinstance(l, dict):
            continue
        ac = limpar_texto(l.get('acordes')).rstrip()
        le = limpar_texto(l.get('letra')).rstrip()
        if not ac.strip():
            ac = ''
        if not le.strip():
            le = ''
        m = re.match(r'^\[(.+)\]$', le.strip())
        nova = m.group(1).strip() if m and not ac else limpar_texto(l.get('secao')).strip().strip('[]').strip()
        if nova:
            if secao:
                res.append({'secao': secao, 'acordes': '', 'letra': ''})
            secao = nova
        if m and not ac:
            continue
        ac = ac.replace('♭', 'b').replace('♯', '#')
        if not ac and le and eh_linha_acordes(le.strip().replace('♭', 'b').replace('♯', '#')):
            ac, le = le.replace('♭', 'b').replace('♯', '#'), ''
        ant = res[-1] if res else None
        if ant and not ac and le and ant['acordes'] and not ant['letra'] and not secao:
            ant['letra'] = le
            continue
        if not ac and not le:
            continue
        res.append({'secao': secao, 'acordes': ac, 'letra': le})
        secao = ''
    if secao:
        res.append({'secao': secao, 'acordes': '', 'letra': ''})
    return res


def limpar_tabela(tabela):
    res = []
    for s in lista_json(tabela):
        if not isinstance(s, dict):
            continue
        grid = [[limpar_texto(c).strip() for c in row]
                for row in (s.get('grid') or []) if isinstance(row, list) and row]
        res.append({**s, 'nome_secao': limpar_texto(s.get('nome_secao')).strip(), 'grid': grid})
    return res


def normaliza(n):
    if not n:
        return ''
    clean = str(n).replace('♭', 'b').replace('♯', '#')
    return ENHAR.get(clean, clean)


def usar_bemol(tom):
    if not tom:
        return False
    t = str(tom).strip().replace('♭', 'b').replace('♯', '#')
    return t in TONS_BEMOL


def transpoe_acorde(acorde, st, bemol=False):
    if st == 0 or not acorde:
        return acorde
    if '/' in acorde:
        return '/'.join(transpoe_acorde(p, st, bemol=bemol) for p in acorde.split('/'))
    m = re.match(r'^([A-G][b#]?)(.*)$', acorde)
    if not m:
        return acorde
    raiz, suf = m.group(1), m.group(2)
    raiz = normaliza(raiz)
    if raiz not in NOTAS:
        return acorde
    escala = NOTAS_BEMOL if bemol else NOTAS
    idx = (NOTAS.index(raiz) + st) % 12
    return escala[idx] + suf


def transpoe_linha(linha, st, bemol=False):
    if not st or not linha:
        return linha
    out = []
    excesso = 0
    for parte in re.findall(r'\s+|\S+', linha):
        if parte[0].isspace():
            n = max(1, len(parte) - excesso)
            excesso -= len(parte) - n
            out.append(' ' * n)
        else:
            novo = transpoe_acorde(parte, st, bemol=bemol) if ACORDE_RE.match(parte) else parte
            excesso += len(novo) - len(parte)
            out.append(novo)
    return ''.join(out)


def transpoe_cifra(cifra, st, bemol=False):
    return [
        {**c, 'acordes': transpoe_linha(c.get('acordes', ''), st, bemol=bemol)}
        for c in cifra
    ]


def transpoe_tabela(tabela, st, bemol=False):
    resultado = []
    for s in tabela:
        novo_grid = [
            [cell if cell == '%' or not ACORDE_RE.match(cell) else transpoe_acorde(cell, st, bemol=bemol)
             for cell in row]
            for row in s.get('grid', [])
        ]
        resultado.append({**s, 'grid': novo_grid})
    return resultado


def tom_apos_st(tom, st):
    if not tom:
        return tom
    clean = str(tom).strip().replace('♭', 'b').replace('♯', '#')
    m = re.match(r'^([A-G][b#]?)(.*)', clean)
    if not m:
        return tom
    raiz = normaliza(m.group(1))
    suf = m.group(2)
    if raiz not in NOTAS:
        return tom
    idx = (NOTAS.index(raiz) + st) % 12
    nova = NOTAS[idx]
    if not suf and nova in MAIORES_BEMOL:
        nova = MAIORES_BEMOL[nova]
    elif suf == 'm' and nova == 'A#':
        nova = 'Bb'
    return nova + suf


def eh_secao(t):
    return len(t) <= 25 and t == t.upper() and bool(re.match(r'^[A-ZÀ-Ý][A-ZÀ-Ý \-]*\d*$', t))


def nome_secao(t):
    return SECOES_PDF.get(t, t.title())


def indent(l):
    return len(l) - len(l.lstrip(' '))


def parse_moises_pdf(dados):
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(dados))
    linhas = []
    for p in reader.pages:
        linhas.extend((p.extract_text(extraction_mode='layout') or '').split('\n'))
    linhas = [unicodedata.normalize('NFC', l.rstrip().replace('\t', '    '))
              for l in linhas if 'moises.ai' not in l.lower()]

    titulo_pdf, tom, corpo = '', 'C', []
    for l in linhas:
        t = l.strip()
        if not t and not corpo:
            continue
        mk = re.match(r'^(?:key|tom|tonalidade)\s*:\s*([A-G][#b]?)\s*(\w+)?', t, re.I)
        if mk and tom == 'C' and not corpo:
            tom = mk.group(1) + ('m' if (mk.group(2) or '').lower() in ('minor', 'menor') else '')
        elif not titulo_pdf:
            titulo_pdf = t
        else:
            corpo.append(l)

    nome = LIXO_TITULO_RE.sub('', titulo_pdf).strip(' -|')
    partes = [p.strip() for p in re.split(r'\s+[-–—|]\s+', nome, maxsplit=1) if p.strip()]
    artista, titulo = (partes[0], partes[1]) if len(partes) == 2 else ('', nome)

    cifra, secao, pendente, teve_secao = [], '', None, False

    def push(acordes, letra):
        nonlocal secao
        cifra.append({'secao': secao or ('' if teve_secao or cifra or letra else 'Intro'),
                      'acordes': acordes, 'letra': letra})
        secao = ''

    def so_acordes(l):
        return '  '.join(l.split())

    for l in corpo:
        t = l.strip()
        if not t:
            continue
        if eh_linha_acordes(t):
            if pendente is not None:
                push(so_acordes(pendente), '')
            pendente = l
        elif eh_secao(t):
            if pendente is not None:
                push(so_acordes(pendente), '')
            pendente, secao, teve_secao = None, nome_secao(t), True
        elif pendente is not None:
            ind = min(indent(pendente), indent(l))
            push(pendente[ind:].rstrip(), l[ind:].rstrip())
            pendente = None
        else:
            push('', t)
    if pendente is not None:
        push(so_acordes(pendente), '')

    return {'titulo': titulo or 'Sem título', 'artista': artista, 'tom': tom,
            'titulo_pdf': titulo_pdf, 'cifra_tradicional': cifra}
