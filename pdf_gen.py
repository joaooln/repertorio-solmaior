"""Geração de PDFs em memória (ReportLab) para músicas e repertórios."""
import io
import re

from cifra_utils import limpar_cifra, pdf_txt, sanitizar_pdf


def cifra_flowables(cifra, secao_st, letra_st, cor_acorde):
    from reportlab.platypus import Paragraph, Flowable
    from reportlab.pdfbase.pdfmetrics import stringWidth

    F_AC, F_LE, T_AC, T_LE, PAD = 'Helvetica-Bold', 'Helvetica', 9.5, 10.5, 3

    class LinhaCifra(Flowable):
        """Acordes desenhados exatamente sobre a sílaba da letra, como um bloco único."""
        def __init__(self, acordes, letra):
            super().__init__()
            self.acordes = [(m.start(), sanitizar_pdf(m.group())) for m in re.finditer(r'\S+', acordes)]
            self.letra = sanitizar_pdf(letra)

        def _posicoes(self, esc):
            ta, tl = T_AC * esc, T_LE * esc
            esp_le, esp_ac = stringWidth(' ', F_LE, tl), stringWidth(' ', F_AC, ta)
            pos, fim = [], 0
            for col, ac in self.acordes:
                if self.letra:
                    x = stringWidth(self.letra[:col], F_LE, tl) + max(0, col - len(self.letra)) * esp_le
                else:
                    x = fim + (3 * esp_ac if pos else 0)
                x = max(x, fim)
                pos.append((x, ac))
                fim = x + stringWidth(ac, F_AC, ta) + esp_ac
            return pos, max(fim, stringWidth(self.letra, F_LE, tl))

        def wrap(self, aw, ah):
            self.esc = 1
            self.pos, largura = self._posicoes(1)
            if largura > aw:
                self.esc = max(0.6, aw / largura)
                self.pos, _ = self._posicoes(self.esc)
            self.h_le = T_LE * self.esc * 1.3 if self.letra else 0
            self.h_ac = T_AC * self.esc * 1.3 if self.acordes else 0
            self.width, self.height = aw, self.h_le + self.h_ac + PAD
            return self.width, self.height

        def draw(self):
            c = self.canv
            if self.letra:
                c.setFillColor(letra_st.textColor)
                c.setFont(F_LE, T_LE * self.esc)
                c.drawString(0, PAD + T_LE * self.esc * 0.3, self.letra)
            if self.acordes:
                c.setFillColor(cor_acorde)
                c.setFont(F_AC, T_AC * self.esc)
                for x, ac in self.pos:
                    c.drawString(x, PAD + self.h_le + T_AC * self.esc * 0.3, ac)

    out, secao_atual = [], ''
    for l in limpar_cifra(cifra):
        if l['secao'] and l['secao'] != secao_atual:
            secao_atual = l['secao']
            out.append(Paragraph(pdf_txt(l['secao']), secao_st))
        if l['acordes']:
            out.append(LinhaCifra(l['acordes'], l['letra']))
        elif l['letra']:
            out.append(Paragraph(pdf_txt(l['letra']), letra_st))
    return out


def grade_flowables(tabela, tab_sec_st, cores):
    from reportlab.platypus import Paragraph, Spacer, Table, TableStyle
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.units import cm
    out = []
    for secao in tabela or []:
        out.append(Paragraph(pdf_txt(secao.get('nome_secao', '')).upper(), tab_sec_st))
        grid = [[sanitizar_pdf(c) for c in row] + [''] * (4 - len(row)) for row in secao.get('grid') or [] if row]
        if grid:
            t = Table(grid, colWidths=[(A4[0] - 4 * cm) / 4] * 4, rowHeights=32)
            t.setStyle(TableStyle([
                ('GRID',          (0, 0), (-1, -1), 0.5, cores['linha']),
                ('ALIGN',         (0, 0), (-1, -1), 'CENTER'),
                ('VALIGN',        (0, 0), (-1, -1), 'MIDDLE'),
                ('FONTNAME',      (0, 0), (-1, -1), 'Helvetica-Bold'),
                ('FONTSIZE',      (0, 0), (-1, -1), 11),
                ('TEXTCOLOR',     (0, 0), (-1, -1), cores['texto']),
                ('ROWBACKGROUNDS', (0, 0), (-1, -1), [cores['fundo'], cores['fundo_alt']]),
            ]))
            out.append(t)
        out.append(Spacer(1, 0.3 * cm))
    return out


def _estilos_base():
    from reportlab.lib import colors
    from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
    from reportlab.lib.enums import TA_CENTER

    styles = getSampleStyleSheet()
    paleta = {
        'GOLD':       colors.HexColor('#d4a853'),
        'GOLD_LIGHT': colors.HexColor('#fbf8f1'),
        'DARK':       colors.HexColor('#1a1815'),
        'MUTED':      colors.HexColor('#757067'),
        'GREY_LINE':  colors.HexColor('#e8e5df'),
        'CHORD':      colors.HexColor('#8a6414'),
    }
    st = {
        'base':    styles['Normal'],
        'titulo':  ParagraphStyle('T',  parent=styles['Normal'], fontSize=20, fontName='Helvetica-Bold', textColor=paleta['DARK'], spaceAfter=8, leading=26),
        'artista': ParagraphStyle('A',  parent=styles['Normal'], fontSize=11, fontName='Helvetica', textColor=paleta['MUTED'], spaceAfter=14, leading=14),
        'notas':   ParagraphStyle('N',  parent=styles['Normal'], fontSize=9.5, fontName='Helvetica-Oblique', textColor=paleta['MUTED'], backColor=paleta['GOLD_LIGHT'], borderPadding=6, spaceAfter=12, leading=13),
        'secao':   ParagraphStyle('S',  parent=styles['Normal'], fontSize=9,  fontName='Helvetica-Bold', textColor=paleta['GOLD'], spaceBefore=10, spaceAfter=4, leading=12, keepWithNext=1),
        'letra':   ParagraphStyle('L',  parent=styles['Normal'], fontSize=10, fontName='Helvetica', textColor=paleta['DARK'], spaceAfter=4, leading=14),
        'tab_sec': ParagraphStyle('TS', parent=styles['Normal'], fontSize=10, fontName='Helvetica-Bold', textColor=paleta['DARK'], alignment=TA_CENTER, spaceBefore=12, spaceAfter=8, keepWithNext=1),
        'indice':  ParagraphStyle('IH', parent=styles['Normal'], fontSize=16, fontName='Helvetica-Bold', textColor=paleta['DARK'], spaceAfter=16),
        'link':    ParagraphStyle('LK', parent=styles['Normal'], fontSize=11, fontName='Helvetica', leading=20, textColor=paleta['DARK']),
    }
    return paleta, st


def _fmt_duracao(musicas):
    total = sum(float(m.get('duracao_min') or 0) for m in musicas)
    if total <= 0:
        return ''
    mins = int(round(total))
    return f'{mins // 60}h {mins % 60}min' if mins >= 60 else f'{mins}min'


def gerar_pdf_repertorio(rep, musicas, modo='completo'):
    from reportlab.lib.pagesizes import A4
    from reportlab.lib import colors
    from reportlab.lib.units import cm
    from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, PageBreak, HRFlowable
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.enums import TA_CENTER
    from reportlab.platypus.flowables import AnchorFlowable

    buf = io.BytesIO()
    p, st = _estilos_base()
    CORES_GRADE = {'linha': p['GREY_LINE'], 'texto': p['DARK'], 'fundo': colors.white, 'fundo_alt': p['GOLD_LIGHT']}

    def add_page_number(canvas, doc):
        page_num = canvas.getPageNumber()
        canvas.setFont('Helvetica', 8)
        canvas.setFillColor(p['MUTED'])
        canvas.drawRightString(A4[0] - 2 * cm, 1 * cm, f'Página {page_num}')
        if page_num > 1:
            canvas.setStrokeColor(p['GREY_LINE'])
            canvas.setLineWidth(0.5)
            canvas.line(2 * cm, A4[1] - 1.2 * cm, A4[0] - 2 * cm, A4[1] - 1.2 * cm)
            canvas.drawString(2 * cm, A4[1] - 1.05 * cm, sanitizar_pdf(rep['nome']).upper())

    doc = SimpleDocTemplate(buf, pagesize=A4,
                            rightMargin=2 * cm, leftMargin=2 * cm, topMargin=2.5 * cm, bottomMargin=2 * cm)
    story = []

    def add_capa(subtitulo=''):
        story.append(Spacer(1, 6 * cm))
        story.append(Paragraph('REPERTÓRIO OFICIAL', ParagraphStyle('SubCapa', parent=st['base'],
            fontSize=10, fontName='Helvetica', textColor=p['GOLD'], alignment=TA_CENTER, spaceAfter=12)))
        story.append(Paragraph(pdf_txt(rep['nome']), ParagraphStyle('C', parent=st['base'],
            fontSize=32, fontName='Helvetica-Bold', textColor=p['DARK'], alignment=TA_CENTER, spaceAfter=14, leading=38)))
        story.append(HRFlowable(width='30%', thickness=1.5, color=p['GOLD'], spaceAfter=20, hAlign='CENTER'))
        dur = _fmt_duracao(musicas)
        info = subtitulo or f"{len(musicas)} música{'s' if len(musicas) != 1 else ''}{f' - {dur}' if dur else ''}"
        story.append(Paragraph(info, ParagraphStyle('CS', parent=st['base'],
            fontSize=11, fontName='Helvetica', textColor=p['MUTED'], alignment=TA_CENTER, spaceAfter=6)))
        story.append(PageBreak())

    def add_sumario():
        story.append(Paragraph('Índice de Músicas', st['indice']))
        story.append(HRFlowable(width='100%', thickness=0.5, color=p['GREY_LINE'], spaceAfter=16))
        for i, m in enumerate(musicas, 1):
            link = (f'<a href="#musica_{i}" color="#1a1815">{i:02d}. <b>{pdf_txt(m["titulo"])}</b></a>'
                    f' <font color="#757067">- {pdf_txt(m["artista"])}</font>'
                    f' <font color="#d4a853">&nbsp;[Tom: {pdf_txt(m["tom"])}]</font>')
            story.append(Paragraph(link, st['link']))
            story.append(HRFlowable(width='100%', thickness=0.5, color=colors.HexColor('#fcfbf9'), spaceAfter=4, spaceBefore=4))
        story.append(PageBreak())

    def add_cifra(m, i):
        story.append(AnchorFlowable(f'musica_{i}'))
        story.append(Paragraph(pdf_txt(m['titulo']), st['titulo']))
        info_linha = f"{pdf_txt(m['artista'])} &nbsp; - &nbsp; Tom: <b><font color='#d4a853'>{pdf_txt(m['tom'])}</font></b>"
        if m.get('bpm'):
            info_linha += f" &nbsp; - &nbsp; {m['bpm']} bpm"
        story.append(Paragraph(info_linha, st['artista']))
        if (m.get('notas') or '').strip():
            story.append(Paragraph(f"<b>Notas:</b> {pdf_txt(m['notas'])}", st['notas']))
        story.append(Paragraph('CIFRA COMPLETA', ParagraphStyle('ST1', parent=st['base'],
            fontSize=8, fontName='Helvetica-Bold', textColor=colors.white, spaceAfter=12,
            backColor=p['DARK'], alignment=TA_CENTER)))
        story.extend(cifra_flowables(m['cifra_tradicional'], st['secao'], st['letra'], p['CHORD']))
        story.append(PageBreak())

    def add_tabela(m, i):
        story.append(AnchorFlowable(f'musica_{i}'))
        story.append(Paragraph(pdf_txt(m['titulo']), st['titulo']))
        info_linha = f"{pdf_txt(m['artista'])} &nbsp; - &nbsp; Tom: <b><font color='#d4a853'>{pdf_txt(m['tom'])}</font></b>"
        story.append(Paragraph(info_linha, st['artista']))
        story.append(Paragraph('MAPA DE ACORDES', ParagraphStyle('ST2', parent=st['base'],
            fontSize=8, fontName='Helvetica-Bold', textColor=colors.white, spaceAfter=12,
            backColor=p['GOLD'], alignment=TA_CENTER)))
        story.extend(grade_flowables(m['tabela'], st['tab_sec'], CORES_GRADE))
        story.append(PageBreak())

    if modo == 'setlist':
        doc2 = SimpleDocTemplate(buf, pagesize=A4,
                                 rightMargin=1.5 * cm, leftMargin=1.5 * cm, topMargin=2 * cm, bottomMargin=2 * cm)
        sl_titulo = ParagraphStyle('SLT', parent=st['base'], fontSize=28, fontName='Helvetica-Bold', textColor=p['DARK'], alignment=TA_CENTER, spaceAfter=6, leading=34)
        sl_sub    = ParagraphStyle('SLS', parent=st['base'], fontSize=12, fontName='Helvetica', textColor=p['MUTED'], alignment=TA_CENTER, spaceAfter=30)
        sl_num    = ParagraphStyle('SLN', parent=st['base'], fontSize=13, fontName='Helvetica-Bold', textColor=p['GOLD'], leading=16)
        sl_song   = ParagraphStyle('SLM', parent=st['base'], fontSize=22, fontName='Helvetica-Bold', textColor=p['DARK'], leading=26, spaceAfter=2)
        sl_info   = ParagraphStyle('SLI', parent=st['base'], fontSize=14, fontName='Helvetica', textColor=p['MUTED'], leading=18, spaceAfter=0)

        dur = _fmt_duracao(musicas)
        sl_story = [
            Paragraph(pdf_txt(rep['nome']), sl_titulo),
            Paragraph(f"{len(musicas)} música{'s' if len(musicas) != 1 else ''}{f' - {dur}' if dur else ''}", sl_sub),
            HRFlowable(width='100%', thickness=1, color=p['GOLD'], spaceAfter=20),
        ]
        for i, m in enumerate(musicas, 1):
            extras = [f"<font color='#d4a853'><b>Tom: {pdf_txt(m['tom'])}</b></font>"]
            if m.get('bpm'):
                extras.append(f"{m['bpm']} bpm")
            if m.get('duracao_min'):
                extras.append(f"{m['duracao_min']}min")
            sl_story.append(Paragraph(f'{i:02d}.', sl_num))
            sl_story.append(Paragraph(pdf_txt(m['titulo']), sl_song))
            sl_story.append(Paragraph(f"{pdf_txt(m['artista'])} &nbsp;&nbsp; {' &nbsp;-&nbsp; '.join(extras)}", sl_info))
            sl_story.append(HRFlowable(width='100%', thickness=0.5, color=p['GREY_LINE'], spaceBefore=14, spaceAfter=14))

        doc2.build(sl_story)
        sufixo = '_setlist'
    elif modo == 'cifra':
        add_capa('Cifras e letras')
        add_sumario()
        for i, m in enumerate(musicas, 1):
            add_cifra(m, i)
        doc.build(story, onFirstPage=add_page_number, onLaterPages=add_page_number)
        sufixo = '_cifras'
    elif modo == 'tabela':
        add_capa('Mapa de acordes')
        add_sumario()
        for i, m in enumerate(musicas, 1):
            add_tabela(m, i)
        doc.build(story, onFirstPage=add_page_number, onLaterPages=add_page_number)
        sufixo = '_tabelas'
    else:
        add_capa()
        add_sumario()
        for i, m in enumerate(musicas, 1):
            add_cifra(m, i)
            add_tabela(m, i)
        doc.build(story, onFirstPage=add_page_number, onLaterPages=add_page_number)
        sufixo = '_completo'

    buf.seek(0)
    nome_arquivo = sanitizar_pdf(rep['nome']).replace(' ', '_') + sufixo + '.pdf'
    return buf, nome_arquivo


def gerar_pdf_musica(m, modo='completo'):
    from reportlab.lib.pagesizes import A4
    from reportlab.lib import colors
    from reportlab.lib.units import cm
    from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, HRFlowable

    buf = io.BytesIO()
    p, st = _estilos_base()
    doc = SimpleDocTemplate(buf, pagesize=A4,
                            rightMargin=2 * cm, leftMargin=2 * cm, topMargin=2.5 * cm, bottomMargin=2 * cm)
    story = [
        Paragraph(pdf_txt(m['titulo']), st['titulo']),
        Paragraph(f"{pdf_txt(m['artista'])} &nbsp; - &nbsp; Tom: <b><font color='#d4a853'>{pdf_txt(m['tom'])}</font></b>"
                  + (f" &nbsp; - &nbsp; {m['bpm']} bpm" if m.get('bpm') else ''), st['artista']),
        HRFlowable(width='100%', thickness=0.5, color=p['GREY_LINE'], spaceAfter=12),
    ]
    if (m.get('notas') or '').strip():
        story.append(Paragraph(f"<b>Notas:</b> {pdf_txt(m['notas'])}", st['notas']))

    if modo != 'tabela' and m['cifra_tradicional']:
        story.extend(cifra_flowables(m['cifra_tradicional'], st['secao'], st['letra'], p['CHORD']))
        if modo == 'completo' and m['tabela']:
            story.append(Spacer(1, 0.5 * cm))
            story.append(HRFlowable(width='100%', thickness=0.5, color=p['GREY_LINE'], spaceAfter=12))

    if modo != 'cifra' and m['tabela']:
        story.extend(grade_flowables(m['tabela'], st['tab_sec'],
            {'linha': p['GREY_LINE'], 'texto': p['DARK'], 'fundo': colors.white, 'fundo_alt': p['GOLD_LIGHT']}))

    doc.build(story)
    buf.seek(0)
    nome_arquivo = f"{sanitizar_pdf(m['titulo']).replace(' ', '_')}_{modo}.pdf"
    return buf, nome_arquivo
