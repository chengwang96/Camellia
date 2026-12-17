"""Generate and check the Camellia slide reference deck from the repository root.

Run python tests/slide-reference-ui.py [deck.pptx [preview.png [report-directory]]].
The first two paths are output files. Supplying a report directory enables
PowerPoint comparison on Windows with pywin32 and desktop Office. The test
opens only the generated deck, read-only, and closes only that presentation.
The standalone index.html includes all pairs and their difference images.
"""
import base64
import collections.abc
from datetime import date
import io
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright
from pptx import Presentation
from pptx.chart.data import CategoryChartData, XyChartData
from pptx.dml.color import RGBColor
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
from pptx.enum.shapes import MSO_SHAPE, MSO_CONNECTOR
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.oxml import parse_xml
from pptx.oxml.ns import nsdecls
from pptx.util import Inches as I, Pt

root = Path(__file__).resolve().parents[1]
deck = Presentation()
deck.slide_width, deck.slide_height = I(13 + 1/3), I(7.5)
deck._element.set('firstSlideNum', '7')
ink, teal, muted, pale = '132F44', '00796E', '485E74', 'E6F5F1'
rgb = RGBColor.from_string


def box(parent, x, y, w, h, label, size=16, color=ink, bold=False, center=False, fill=None):
    s = parent.shapes.add_textbox(I(x), I(y), I(w), I(h))
    if fill:
        s.fill.solid()
        s.fill.fore_color.rgb = rgb(fill)
    tf = s.text_frame
    tf.vertical_anchor = MSO_ANCHOR.MIDDLE
    tf.word_wrap = False
    tf.margin_top = tf.margin_bottom = 0
    for i, line in enumerate(label.splitlines()):
        p = tf.add_paragraph() if i else tf.paragraphs[0]
        p.alignment = PP_ALIGN.CENTER if center else PP_ALIGN.LEFT
        r = p.add_run()
        r.text = line
        r.font.name = 'Microsoft YaHei'
        r.font.size = Pt(size)
        r.font.bold = bold
        r.font.color.rgb = rgb(color)
    return s


def page(title, note):
    s = deck.slides.add_slide(deck.slide_layouts[6])
    n = len(deck.slides)
    box(s, .58, .25, 10, .38, 'CAMELLIA   /   PPTX     •     %02d' % n, 12, teal, True)
    box(s, .55, .75, 12, .68, title, 30, ink, True)
    box(s, .6, 6.59, 12.1, .57, '核对    ' + note, 13, teal, False, False, pale)
    return s


def shape(s, kind, x, y, w, h, color=teal):
    item = s.shapes.add_shape(kind, I(x), I(y), I(w), I(h))
    item.fill.solid()
    item.fill.fore_color.rgb = rgb(color)
    item.line.fill.background()
    return item


s = page('中英文混排与边距', '三组文字上下留白均衡。高亮在第一个词上，右侧竖排从上往下读。')
for i, (title, a, b) in enumerate([
    ('模型研究', 'Machine Learning', '脑网络与多模态表征'),
    ('数据分析', 'NeuroClaw 可复现分析', 'NeuroDiscovery 自主研究'),
    ('科研工具', 'Rosella 与银弹平台', '医学影像标注工具'),
]):
    x = .7 + 3.76*i
    frame = shape(s, MSO_SHAPE.ROUNDED_RECTANGLE, x, 2.15, 3.44, 1.62, 'FFFFFF')
    frame.line.color.rgb = rgb(teal)
    frame.line.width = Pt(1)
    box(s, x, 2.28, 3.44, .43, title, 17, ink, True, True)
    box(s, x, 2.76, 3.44, .39, a, 13, muted, False, True)
    box(s, x, 3.12, 3.44, .39, b, 13, muted, False, True)
v = box(s, 12, 2, .62, 3.6, '纵向排版', 16, teal, True, True)
v.text_frame._txBody.bodyPr.set('vert', 'eaVert')
p = box(s, .65, 4.45, 10, .65, '重点', 20, ink, True).text_frame.paragraphs[0]
p.runs[0]._r.get_or_add_rPr().insert(1, parse_xml(f'<a:highlight {nsdecls("a")}><a:srgbClr val="FFE38F"/></a:highlight>'))
r = p.add_run()
r.text = '    字体与间距    /    Typography  0123456789'
r.font.size = Pt(18)
r.font.color.rgb = rgb(ink)

s = page('流程图与连接线', '上排依次为三角形、菱形、六边形、梯形和平行四边形。下排两条线分别折转和弯曲。')
for i, kind in enumerate(['ISOSCELES_TRIANGLE', 'DIAMOND', 'HEXAGON', 'TRAPEZOID', 'PARALLELOGRAM']):
    shape(s, getattr(MSO_SHAPE, kind), .85 + 2.47*i, 1.9, 1.66, 1.34, teal if i % 2 == 0 else ink)
for i, kind in enumerate(['RIGHT_ARROW', 'LEFT_ARROW', 'UP_ARROW', 'DOWN_ARROW']):
    shape(s, getattr(MSO_SHAPE, kind), .8 + 1.51*i, 4.32, 1.17, 1.1)
for i, kind in enumerate([MSO_CONNECTOR.ELBOW, MSO_CONNECTOR.CURVE]):
    line = s.shapes.add_connector(kind, I(7.2 + i*2.9), I(4), I(9.35 + i*2.9), I(5.75))
    line.line.color.rgb = rgb(ink)
    line.line.width = Pt(3)

s = page('图像裁剪与拉伸', '左图四色齐全，中图只剩蓝绿两色，右图横向拉伸。所有图像都应铺满各自的区域。')
image = Image.new('RGB', (800, 400))
draw = ImageDraw.Draw(image)
for i, color in enumerate(['#E5AB43', '#24538A', '#00837A', '#B85442']):
    draw.rectangle((200*i, 0, 200*i+199, 399), fill=color)
    draw.ellipse((200*i+38, 138, 200*i+162, 262), outline='white', width=6)
data = io.BytesIO()
image.save(data, 'PNG')
for x, w, h, title in [(.65, 4, 2, '原图'), (5, 2, 2, '左右各裁去 25%'), (7.35, 5.3, 2, '横向拉伸')]:
    pic = s.shapes.add_picture(data, I(x), I(2.45), I(w), I(h))
    if x == 5:
        pic.crop_left = pic.crop_right = .25
    box(s, x, 4.72, w, .52, title, 14, muted, False, True)

s = page('组合缩放与编号', '右侧组合放大至 150%。编号从 III 开始，右下角页码为 10，隐藏文字不应出现。')
for x, factor in [(.7, 1), (5.4, 1.5)]:
    group = s.shapes.add_group_shape()
    box(group, x, 2, 4, 1.1, '研究组  /  Group', 18, teal, True, True, pale)
    group.width, group.height = I(4*factor), I(1.1*factor)
listing = box(s, .75, 4.05, 7, 1.8, '采集数据\n清理样本\n分析结果', 17)
for i, p in enumerate(listing.text_frame.paragraphs):
    start = ' startAt="3"' if i == 0 else ''
    p._p.get_or_add_pPr().append(parse_xml(f'<a:buAutoNum {nsdecls("a")} type="romanUcPeriod"{start}/>'))
hidden = box(s, 8, 4, 3, .5, 'HIDDEN_SENTINEL')
hidden._element.nvSpPr.cNvPr.set('hidden', '1')
p = box(s, 11, 5, 1, .6, '10', 18).text_frame.paragraphs[0]
p.clear()
p._p.append(parse_xml(f'<a:fld {nsdecls("a")} id="{{36A2F66B-8A23-490B-9389-3D75A449F91C}}" type="slidenum"><a:rPr sz="1800"/><a:t>10</a:t></a:fld>'))

s = page('数据缺失与数学公式', 'B 列留空，C 列为 32。B 位置不应出现柱子。下方公式中的分数线上下分别是 1 和 2。')
data = CategoryChartData()
data.categories = ['A', 'B', 'C']
data.add_series('Score', [16, None, 32])
s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, I(.7), I(1.8), I(5.45), I(2.95), data)
table = s.shapes.add_table(2, 4, I(6.85), I(2), I(5.5), I(1.65)).table
for i, value in enumerate(['样本', 'A', 'B', 'C', '得分', '16', '', '32']):
    c = table.cell(i//4, i%4)
    c.fill.solid()
    c.fill.fore_color.rgb = rgb(teal if i < 4 else pale)
    c.text = value
    for r in c.text_frame.paragraphs[0].runs:
        r.font.size = Pt(16)
        r.font.color.rgb = rgb('FFFFFF' if i < 4 else ink)
p = box(s, .75, 5, 5, .9, '比例    x = ', 21).text_frame.paragraphs[0]
p._p.append(parse_xml("""<a14:m xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:oMath><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath></a14:m>"""))

s = page('透明度、裁剪与图片填充', '左图半透明，中图有圆角、边框和阴影，右图是以图片填充的椭圆。')
source = deck.slides[2].shapes
blob = next(item.image.blob for item in source if hasattr(item, 'image'))
pic = s.shapes.add_picture(io.BytesIO(blob), I(.75), I(2.45), I(3.65), I(2))
pic._element.blipFill.blip.append(parse_xml(f'<a:alphaModFix {nsdecls("a")} amt="50000"/>'))
pic = s.shapes.add_picture(io.BytesIO(blob), I(4.82), I(2.45), I(3.65), I(2))
pic._element.spPr.prstGeom.set('prst', 'roundRect')
pic.line.color.rgb = rgb(ink)
pic.line.width = Pt(2)
pic._element.spPr.append(parse_xml(f'<a:effectLst {nsdecls("a")}><a:outerShdw dist="70000" dir="5400000" blurRad="70000"><a:srgbClr val="334455"/></a:outerShdw></a:effectLst>'))
item = shape(s, MSO_SHAPE.OVAL, 8.9, 2.45, 3.65, 2)
rid = pic._element.blipFill.blip.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed')
props = item._element.spPr
props.replace(props.solidFill, parse_xml(f'<a:blipFill {nsdecls("a", "r")}><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>'))
for i, label in enumerate(['50% 透明度', '圆角与投影', '椭圆蒙版']):
    box(s, .75 + 4.07*i, 4.85, 3.65, .5, label, 15, muted, False, True)

s = page('表格主题与合并单元格', '表头使用强调色，数据行交替着色，样本组 A 跨两行。')
table = s.shapes.add_table(5, 4, I(1), I(1.95), I(11.3), I(3.7)).table
table.cell(1, 0).merge(table.cell(2, 0))
for r, row in enumerate([['组别', '样本', '准确率', '延迟'], ['A', '01', '91%', '18 ms'],
                         ['', '02', '94%', '16 ms'], ['B', '03', '90%', '20 ms'], ['C', '04', '92%', '19 ms']]):
    for c, label in enumerate(row):
        if label:
            cell = table.cell(r, c)
            cell.text = label
            cell.vertical_anchor = MSO_ANCHOR.MIDDLE
            cell.text_frame.paragraphs[0].runs[0].font.size = Pt(17)

s = page('科研图表与坐标配对', '散点坐标依次为 (1, 8)、(3, 2)、(7, 6)。检查横坐标间距。')
xy = XyChartData()
series = xy.add_series('Test')
for x, y in [(1, 8), (3, 2), (7, 6)]:
    series.add_data_point(x, y)
trend = CategoryChartData()
trend.categories = ['A', 'B', 'C']
trend.add_series('Score', (16, 8, 32))
for i, kind in enumerate([XL_CHART_TYPE.COLUMN_CLUSTERED, XL_CHART_TYPE.LINE_MARKERS, XL_CHART_TYPE.XY_SCATTER]):
    box(s, .65 + 4.1*i, 1.85, 3.75, .5, ['柱状图', '折线图', '散点图'][i], 16, teal, True, True)
    s.shapes.add_chart(kind, I(.65+4.1*i), I(2.7), I(3.75), I(2.7), [data, trend, xy][i])

s = page('编号继承与文字旋转', '左侧主项为 C、D、E，子项从 1 开始。右侧文字旋转，底框保持水平。')
lst = box(s, 1, 2, 4.7, 3.6, '数据准备\n样本清理\n数据分组\n模型训练\n结果验证', 20)
style = lst.text_frame._txBody.find('{http://schemas.openxmlformats.org/drawingml/2006/main}lstStyle')
style.append(parse_xml(f'<a:lvl1pPr {nsdecls("a")}><a:buAutoNum type="alphaUcPeriod" startAt="3"/></a:lvl1pPr>'))
style.append(parse_xml(f'<a:lvl2pPr {nsdecls("a")} marL="457200"><a:buAutoNum type="arabicPeriod"/></a:lvl2pPr>'))
for p in lst.text_frame.paragraphs[1:3]:
    p.level = 1
rotated = box(s, 6.35, 2.3, 5.6, 2.6, '独立旋转  /  15°', 22, teal, True, True, pale)
rotated.text_frame._txBody.bodyPr.set('rot', '900000')

s = page('综合示例    /    实验结果', '检查图片、主题表格和标题是否对齐，检查文字是否溢出。以下数据仅用于排版测试。')
box(s, .65, 1.76, 6, .6, '01    样本分区', 18, teal, True)
box(s, 7.05, 1.76, 5, .6, '02    指标对照', 18, teal, True)
s.shapes.add_picture(io.BytesIO(blob), I(.75), I(2.52), I(5.6), I(2.8))
table = s.shapes.add_table(4, 3, I(7.15), I(2.52), I(5.3), I(2.8)).table
for i, label in enumerate(['模型', '准确率', '召回率', 'A', '91%', '88%', 'B', '93%', '90%', 'C', '96%', '92%']):
    cell = table.cell(i//3, i%3)
    cell.text = label
    cell.vertical_anchor = MSO_ANCHOR.MIDDLE
    cell.text_frame.paragraphs[0].runs[0].font.size = Pt(16)
box(s, .65, 5.63, 12, .5, '模型 C 的准确率比模型 A 高 5 个百分点。', 16, muted)

s = page('堆叠与负数', '左图正负值分别堆叠，右图每一行合计为 100%。')
for idx, kind in enumerate([XL_CHART_TYPE.COLUMN_STACKED, XL_CHART_TYPE.BAR_STACKED_100]):
    values = CategoryChartData()
    values.categories = ['A', 'B', 'C']
    values.add_series('Alpha', (20, 35, 15))
    values.add_series('Beta', (10, -10 if not idx else 10, 25))
    ch = s.shapes.add_chart(kind, I(.65 + idx*6.15), I(1.82), I(5.8), I(4.3), values).chart
    ch.has_legend = True
    ch.legend.include_in_layout = False
    ch.series[0].format.fill.solid()
    ch.series[0].format.fill.fore_color.rgb = rgb(teal)

s = page('饼图与环形图', '三组数据占比分别为 50%、30%、20%，图例与扇区颜色对应。')
for idx, kind in enumerate([XL_CHART_TYPE.PIE, XL_CHART_TYPE.DOUGHNUT]):
    values = CategoryChartData()
    values.categories = ['A', 'B', 'C']
    values.add_series('Sample', (50, 30, 20))
    ch = s.shapes.add_chart(kind, I(.65 + idx*6.15), I(1.82), I(5.8), I(4.3), values).chart
    ch.has_legend = True
    ch.plots[0].has_data_labels = True
    labels = ch.plots[0].data_labels
    labels.show_value = False
    labels.show_percentage = True

s = page('对数坐标与误差棒', '两条曲线在第二次测量时重合。右侧散点的 X 和 Y 每隔一格都扩大十倍。')
from pptx.enum.chart import XL_MARKER_STYLE
from pptx.enum.dml import MSO_LINE_DASH_STYLE
values = CategoryChartData()
values.categories = ['T1', 'T2', 'T3', 'T4']
values.add_series('A', [12, 20, 13, 23])
values.add_series('B', [21, 20, 24, 15])
ch = s.shapes.add_chart(XL_CHART_TYPE.LINE_MARKERS, I(.55), I(1.85), I(6.1), I(4.1), values).chart
ch.has_legend = False
ch.category_axis.axis_title.text_frame.text = 'Time'
ch.value_axis.axis_title.text_frame.text = 'Score'
ch.value_axis.minimum_scale = 0
ch.value_axis.maximum_scale = 30
ch.series[0].marker.style = XL_MARKER_STYLE.SQUARE
ch.series[1].marker.style = XL_MARKER_STYLE.TRIANGLE
ch.series[1].format.line.dash_style = MSO_LINE_DASH_STYLE.DASH
ch.series[1].format.line.width = Pt(2)
ser = ch.series[0]._element
ser.insert(ser.index(ser.find('{http://schemas.openxmlformats.org/drawingml/2006/chart}cat')),
    parse_xml(f'<c:errBars {nsdecls("c")}><c:errDir val="y"/><c:errBarType val="both"/><c:errValType val="fixedVal"/><c:val val="2"/></c:errBars>'))
xy = XyChartData()
for name, ys in [('A', [2, 20, 200]), ('B', [200, 20, 2])]:
    series = xy.add_series(name)
    for x, y in zip([1, 10, 100], ys):
        series.add_data_point(x, y)
ch = s.shapes.add_chart(XL_CHART_TYPE.XY_SCATTER, I(6.8), I(1.85), I(6), I(4.1), xy).chart
ch.has_legend = False
ch.series[0].marker.style = XL_MARKER_STYLE.DIAMOND
ch.series[1].marker.style = XL_MARKER_STYLE.CIRCLE
for axis, label in [(ch.category_axis, 'Dose'), (ch.value_axis, 'Response')]:
    axis.minimum_scale = .1
    axis.maximum_scale = 1000
    axis.axis_title.text_frame.text = label
    axis.has_major_gridlines = True
    axis._element.find('{http://schemas.openxmlformats.org/drawingml/2006/chart}scaling').insert(0,
        parse_xml(f'<c:logBase {nsdecls("c")} val="10"/>'))

s = page('正负刻度与翻转图形', '横轴穿过零点。图例保留 A 和 B，箭头内的文字与原生方向一致。')
values = CategoryChartData()
values.categories = ['A', 'B', 'C']
values.add_series('Experimental group A', [-.3, .1, .2])
values.add_series('Experimental group B', [.2, -.1, .3])
ch = s.shapes.add_chart(XL_CHART_TYPE.LINE_MARKERS, I(.55), I(1.85), I(7), I(4.1), values).chart
ch.has_legend = True
ch.legend.position = XL_LEGEND_POSITION.RIGHT
ch.value_axis.minimum_scale = -.3
ch.value_axis.maximum_scale = .3
ch.value_axis.major_unit = .1
for i, key in enumerate(['flipH', 'flipV']):
    arrow = shape(s, MSO_SHAPE.RIGHT_ARROW, 8, 2+i*2, 4.6, 1.5)
    arrow.text = 'Camellia 123'
    arrow.text_frame.paragraphs[0].alignment = PP_ALIGN.CENTER
    arrow.text_frame.paragraphs[0].font.size = Pt(18)
    arrow._element.spPr.xfrm.set(key, '1')

s = page('日期间距与堆叠误差棒', '前两次测量相隔一天，第三次在月底。误差棒以第二层柱顶为中心。')
values = CategoryChartData()
values.categories = [date(2024, 1, day) for day in (1, 2, 31)]
values.add_series('January', [10, 20, 30])
ch = s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, I(.55), I(1.85), I(6.1), I(4.1), values).chart
ch.category_axis.tick_labels.number_format = 'mm-dd'
values = CategoryChartData()
values.categories = ['A', 'B', 'C']
values.add_series('Base', [40, 20, 30])
values.add_series('Delta', [20, 30, 10])
ch = s.shapes.add_chart(XL_CHART_TYPE.COLUMN_STACKED, I(6.8), I(1.85), I(6), I(4.1), values).chart
ch.value_axis.maximum_scale = 80
ser = ch.series[1]._element
ser.insert(ser.index(ser.find('{http://schemas.openxmlformats.org/drawingml/2006/chart}cat')),
    parse_xml(f'<c:errBars {nsdecls("c")}><c:errDir val="y"/><c:errBarType val="both"/><c:errValType val="fixedVal"/><c:val val="5"/></c:errBars>'))

s = page('平滑折线与散点连线', '左侧按类别等距排列，右侧按实际 X 值定位。曲线经过每个采样点。')
values = CategoryChartData()
values.categories = ['A', 'B', 'C', 'D', 'E']
ys = [2, 7, 4, 8, 3]
values.add_series('Line', ys)
xy = XyChartData()
series = xy.add_series('Scatter')
for x, y in zip([1, 2, 4, 7, 9], ys):
    series.add_data_point(x, y)
for i, (kind, data) in enumerate([(XL_CHART_TYPE.LINE_MARKERS, values), (XL_CHART_TYPE.XY_SCATTER_SMOOTH, xy)]):
    ch = s.shapes.add_chart(kind, I(.55+i*6.25), I(1.85), I(6), I(4.1), data).chart
    ch.has_legend = False
    ch.value_axis.minimum_scale = 0
    ch.value_axis.maximum_scale = 10
    # python-pptx's XY series setter leaves the explicit false flag in place.
    ch.series[0]._element.find('{http://schemas.openxmlformats.org/drawingml/2006/chart}smooth').set('val', '1')
    if i:
        ch.category_axis.minimum_scale = 0
        ch.category_axis.maximum_scale = 10

s = page('密集中文正文与自动换行', '比较左右正文的换行位置、段落间距和末行留白。')
for i, size in enumerate([16,18]):
    block = s.shapes.add_textbox(I(.65+6.15*i), I(1.85), I(5.75), I(4.25))
    tf = block.text_frame
    tf.word_wrap = True
    tf.auto_size = None
    tf.margin_left = tf.margin_right = I(.18)
    tf.margin_top = I(.12)
    for j, line in enumerate([
        '对照实验包含两组样本，每组记录 120 次测量。图中每个点代表一次独立观测，横轴表示采样时间。',
        '分析前先检查原始数据，标记缺失值与异常值。样本量不足时，保留空白并说明原因。',
        '结果以均值和标准差（SD）表示。请结合 95% 置信区间判断差异，避免只看曲线的峰值。']):
        p = tf.add_paragraph() if j else tf.paragraphs[0]
        p.space_after = Pt(8)
        r = p.add_run()
        r.text = line
        r.font.name = 'Microsoft YaHei'
        r.font.size = Pt(size)
        r.font.color.rgb = rgb(ink)
        r._r.get_or_add_rPr().append(parse_xml(f'<a:ea {nsdecls("a")} typeface="Microsoft YaHei"/>'))

s = page('显示单位与线性趋势', '纵轴和标签以千为单位，拟合使用完整数据。')
xy = XyChartData()
series = xy.add_series('A')
for x,y in [(1,2000),(2,4000),(3,3000),(4,6000),(5,7000)]:
    series.add_data_point(x,y)
ch = s.shapes.add_chart(XL_CHART_TYPE.XY_SCATTER,I(1),I(1.75),I(11),I(4.5),xy).chart
ch.has_legend = False
ch.value_axis.maximum_scale = 9000
ch.value_axis.major_unit = 3000
ch.value_axis.minor_unit = 1000
ch.value_axis.has_minor_gridlines = True
ch.value_axis._element.append(parse_xml(f'<c:dispUnits {nsdecls("c")}><c:builtInUnit val="thousands"/><c:dispUnitsLbl/></c:dispUnits>'))
ser = ch.series[0]._element
idx = ser.index(ser.find('{http://schemas.openxmlformats.org/drawingml/2006/chart}xVal'))
ser.insert(idx,parse_xml(f'<c:dLbls {nsdecls("c")}><c:dLbl><c:idx val="1"/><c:delete val="1"/></c:dLbl><c:dLblPos val="t"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="1"/></c:dLbls>'))
ser.insert(idx+1,parse_xml(f'<c:trendline {nsdecls("c")}><c:trendlineType val="linear"/><c:dispRSqr val="1"/><c:dispEq val="1"/></c:trendline>'))

slide_count = 18
folder = tempfile.TemporaryDirectory()
output = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(folder.name) / 'reference.pptx'
deck.save(output)
assert len(Presentation(output).slides) == slide_count
script = """require('./src/main/office-preview').readOfficePreview(process.argv[1], 'presentation')
  .then(result => process.stdout.write(JSON.stringify(result)))"""
html = json.loads(subprocess.check_output(['node', '-e', script, str(output.resolve())], cwd=root))['html']
with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page()
    page.set_content(html)
    for width in [1120, 620]:
        page.set_viewport_size({'width': width, 'height': 780})
        slides = page.locator('.slide')
        assert slides.count() == slide_count
        assert '1/27/13' not in page.locator('body').inner_text()
        assert slides.nth(3).get_by_text('10', exact=True).count() == 1
        if width == 620 and len(sys.argv) > 2:
            page.screenshot(path=sys.argv[2], full_page=True)
        assert page.locator('[style*="writing-mode:vertical-rl"]').count() == 1
        assert page.locator('span[style*="background-color"]').count() >= 1
        assert page.locator('[style*="clip-path"]').evaluate_all(
            'els => els.filter(e=>getComputedStyle(e).clipPath !== "none").length') == 11
        assert page.locator('.connector path').count() == 2
        pics = slides.nth(2).locator('.picture img')
        assert pics.count() == 3
        assert pics.nth(1).evaluate('e => Math.abs(e.width / e.parentElement.offsetWidth - 2) < 0.03')
        assert pics.last.evaluate('e => getComputedStyle(e).objectFit') == 'fill'
        text = slides.nth(3).inner_text()
        assert [line for line in text.splitlines() if line.endswith(('采集数据','清理样本','分析结果'))] == [
            'III.采集数据', 'I.清理样本', 'II.分析结果'], text
        assert 'HIDDEN_SENTINEL' not in html
        heights = page.locator('.group span').evaluate_all('els => els.map(e=>e.getBoundingClientRect().height)')
        assert abs(heights[1]/heights[0] - 1) < .05, heights
        widths = slides.nth(3).locator('.group').evaluate_all('els => els.map(e=>e.getBoundingClientRect().width)')
        assert abs(widths[1]/widths[0] - 1.5) < .01
        assert slides.first.locator('.shape').evaluate_all(
            'els => els.filter(e=>getComputedStyle(e).boxShadow!=="none").length') >= 3
        assert slides.nth(1).locator('.connector').last.evaluate('e=>getComputedStyle(e).filter.includes("drop-shadow")')
        assert 'Microsoft YaHei' in slides.first.get_by_text('字体与间距', exact=False).last.evaluate('e=>getComputedStyle(e).fontFamily')
        cards = slides.first.locator('.shape').evaluate_all("""els => els.filter(e=>e.style.borderRadius)
          .map(e => {
            const box = e.getBoundingClientRect()
            const lines = els.flatMap(n=>[...n.querySelectorAll('span')]).map(n=>n.getBoundingClientRect())
              .filter(r=>r.left>=box.left && r.right<=box.right && r.top>=box.top && r.bottom<=box.bottom)
            return [lines.length, Math.min(...lines.map(r=>Math.min(r.top-box.top,box.bottom-r.bottom)/box.height))]
          })""")
        assert len(cards) == 3 and all(n == 3 and gap > .06 for n, gap in cards), cards
        assert slides.nth(4).locator('.chart td').all_text_contents() == ['16', '', '32']
        assert page.locator('mfrac').count() == 1
        if width == 1120 and len(sys.argv) > 3:
            proof = Path(sys.argv[3]).resolve()
            proof.mkdir(parents=True, exist_ok=True)
            style = page.add_style_tag(content='.slide-page{width:1072px;margin:0}.slide-page h2{display:none}.slide{box-shadow:none}')
            for i, slide in enumerate(slides.all(), 1):
                slide.screenshot(path=proof / f'preview-{i}.png')
            style.evaluate('e => e.remove()')
        pictures = slides.nth(5).locator('.picture')
        assert pictures.first.locator('img').evaluate('e => getComputedStyle(e).opacity') == '0.5'
        assert pictures.last.evaluate("""e => {
            const s = getComputedStyle(e)
            return parseFloat(s.borderRadius)>0 && s.boxShadow!=='none' && s.outlineStyle==='solid'
        }""")
        assert slides.nth(5).locator('.shape img').count() == 1
        rows = slides.nth(6).locator('tr')
        assert rows.nth(1).locator('td[rowspan="2"]').count() == 1
        colors = rows.evaluate_all('rows => rows.map(r=>getComputedStyle(r.lastElementChild).backgroundColor)')
        assert colors[1] == colors[3] and len(set(colors)) == 3, colors
        scatter = slides.nth(7).locator('.chart').last
        assert scatter.locator('td').all_text_contents() == ['1', '3', '7', '8', '2', '6']
        assert page.locator('.chart > svg').count() == 16
        fit = slides.nth(17).locator('.chart')
        assert fit.locator('.trendline').count() == 1 and fit.locator('.minor-grid').count() == 6
        fit_text = fit.locator('svg text').all_text_contents()
        assert 'thousands' in fit_text and any('R²' in t and '1200x' in t for t in fit_text), fit_text
        assert 'A, 3' in fit_text and 'A, 4' not in fit_text, fit_text
        assert slides.nth(4).locator('.chart svg rect').count() == 2
        assert scatter.locator('.plot [data-x]').count() == 3
        assert slides.nth(7).locator('.chart').nth(1).locator('.plot path[d*="L"]:not([data-x])').count() == 1
        assert slides.nth(10).locator('svg rect[fill="#00796e"]').count() >= 6
        assert slides.nth(10).locator('.chart').first.locator(':scope > svg').evaluate("""svg => {
            const b = [...svg.querySelectorAll('text')].find(t=>t.textContent==='B')
            const bars = svg.querySelectorAll('rect:has(title)')
            return !!(bars[bars.length-1].compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
        }""")
        assert '100%' in slides.nth(10).locator('.chart').last.inner_text()
        assert slides.nth(11).locator('.chart path').count() == 6
        assert '50%' in slides.nth(11).locator('.chart').first.inner_text()
        assert slides.nth(8).locator('[style*="rotate(15deg)"]').count() == 1
        labels = slides.nth(8).inner_text()
        assert all(label in labels for label in ['C.', 'D.', 'E.', '1.', '2.']), labels
        scientific = slides.nth(12)
        assert scientific.locator('.error-bar').count() == 4
        assert scientific.locator('.plot path[stroke-dasharray]').count() >= 1
        assert all(word in scientific.inner_text() for word in ['Dose','Response','Time','Score'])
        for j, n in enumerate([4, 3]):
            pts = scientific.locator('.plot').nth(j).locator('[data-x]').evaluate_all(
                'els => els.map(e=>[Number(e.dataset.x),Number(e.dataset.y)])')
            assert len(pts) == 2*n and pts[1] == pts[n+1], pts
            assert abs(pts[2][0] - 2*pts[1][0] + pts[0][0]) < .001
            if j:
                assert abs(pts[2][1] - 2*pts[1][1] + pts[0][1]) < .001
        mixed = slides.nth(13).locator('.chart')
        assert mixed.locator('.legend-entry').evaluate_all(
            "els => els.map(e=>[...e.querySelectorAll('text')].map(t=>t.textContent).join(' '))"
        ) == ['Experimental group A', 'Experimental group B']
        assert mixed.evaluate("""e => {
            const ticks = [...e.querySelectorAll('text')]
            const zero = ticks.find(t=>t.textContent==='0')
            const axis = [...e.querySelectorAll('line')].find(l=>l.getAttribute('y1')===l.getAttribute('y2'))
            const points = e.querySelectorAll('.plot > [data-x]')
            return zero && Math.abs(zero.getBBox().y+zero.getBBox().height/2 - axis.y1.baseVal.value)<5
                && points.length===6 && points[0].getAttribute('d').startsWith('M0 -1L')
                && points[3].getAttribute('d').startsWith('M-1 -1H')
        }""")
        dated, stacked = slides.nth(14).locator('.chart').all()
        assert dated.evaluate("""e => {
            const dates = [...e.querySelectorAll('text')].filter(t=>/^01-/.test(t.textContent))
            const bars = [...e.querySelectorAll('.plot rect')].map(b=>b.getBoundingClientRect())
            return dates.length>=3 && dates.every((t,i)=>!i || t.getBoundingClientRect().left >
                dates[i-1].getBoundingClientRect().right) && bars.length===3 && bars[0].right<bars[1].left
                && Math.abs((bars[2].x-bars[1].x)/(bars[1].x-bars[0].x)-29)<.01
        }""")
        assert stacked.evaluate("""e => {
            const bars = [...e.querySelectorAll('.plot rect')].slice(3)
            const errors = [...e.querySelectorAll('.error-bar')]
            return errors.length===3 && errors.every((err,i)=>{
                const b = err.getBBox()
                return Math.abs(b.y+b.height/2 - bars[i].getBBox().y)<.01
            })
        }""")
        for ch in slides.nth(15).locator('.chart').all():
            assert ch.locator('.plot svg path').get_attribute('d').count('C') == 4
            assert ch.locator('.plot [data-x]').count() == 5
    browser.close()
print(f'{slide_count} reference slides passed at 1120 and 620 px')

# Optional third argument enables native comparison on Windows with Office.
if len(sys.argv) > 3:
    import win32com.client
    from PIL import ImageChops, ImageStat
    app = win32com.client.Dispatch('PowerPoint.Application')
    ppt = app.Presentations.Open(str(output.resolve()), ReadOnly=True, WithWindow=False)
    try:
        assert ppt.Slides.Count == slide_count
        for i in range(1, slide_count + 1):
            ppt.Slides(i).Export(str(proof / f'office-{i}.png'), 'PNG', 1072, 603)
    finally:
        ppt.Close()
        del ppt, app
    # Regions are in the 1072 x 603 reference image. Compare ink, excluding
    # white and pale backgrounds, so blank space cannot hide a layout change.
    regions = {
        # Stay inside the rounded corners. Measure each line independently
        # so an overlong title cannot mask a shifted last line.
        1: [(f'{side}-{line}', (x-118, top, x+118, bottom))
            for side, x in [('left',195), ('middle',526), ('right',857)]
            for line, top, bottom in [('title',182,219), ('body',219,251), ('last',251,294)]],
        2: [('hexagon', (455,145,610,270)), ('trapezoid', (654,145,807,270)),
            ('arrow', (55,340,166,447)), ('curve', (800,311,1000,477))],
        4: [('small-group', (65,165,393,244)), ('large-group', (440,165,908,288)),
            ('numbering', (50,350,195,450))],
        17: [('dense-left',(50,145,520,510)), ('dense-right',(545,145,1030,510))],
    }
    local = {}
    report = []

    def compare_charts(i, images):
        # Check the actual ink against Office independently of the SVG assertions.
        def mask(image, rect, matches):
            region = image.crop(rect).convert('RGB')
            result = Image.new('L', region.size)
            pixels = region.get_flattened_data() if hasattr(region, 'get_flattened_data') else region.getdata()
            result.putdata([255 if matches(*p) else 0 for p in pixels])
            assert result.getbbox(), (i, rect)
            return result

        if i == 14:
            for key, y in [('flipH', 221), ('flipV', 382)]:
                letters = []
                for image in images:
                    ink = mask(image, (720,y-19,930,y+19), lambda r,g,b: r>120 and g>160 and b>160)
                    letters.append(ink.crop(ink.getbbox()).resize((110,16)))
                def distance(other):
                    return ImageStat.Stat(ImageChops.difference(letters[0],other)).mean[0]
                normal, reflected = distance(letters[1]), distance(letters[1].transpose(Image.Transpose.FLIP_LEFT_RIGHT))
                assert normal < reflected, (key, normal, reflected)
                local[key] = dict(direction_margin=round(reflected-normal, 2))
        elif i == 15:
            # Compare bar positions, widths and error stem midpoints, excluding grid lines.
            for color, match in [('blue',lambda r,g,b:b>r+55), ('red',lambda r,g,b:r>b+55),
                                 ('green',lambda r,g,b:g>b+55)]:
                bounds = [mask(im,(92,210,530,439),match).getbbox() for im in images]
                delta = max(abs(bounds[0][k]-bounds[1][k]) for k in (0,2))
                assert delta <= 4, (color,bounds)
                local['date-'+color] = dict(edge_px=delta)
            for x in (663,805,946):
                centers = []
                for im in images:
                    stem = mask(im,(x-7,190,x+7,338),lambda r,g,b:max(r,g,b)<115)
                    ys = [y for y in range(stem.height) if 0 < stem.crop((0,y,14,y+1)).histogram()[255] < 10]
                    assert len(ys) > 20, (x,ys)
                    centers.append((max(ys)+min(ys))/2)
                assert abs(centers[0]-centers[1]) < 5, centers
                local['error-'+str(x)] = dict(center_px=abs(centers[0]-centers[1]))
        elif i == 16:
            for key, x in [('smooth-line',105),('smooth-scatter',610)]:
                traces = []
                for im in images:
                    ink = mask(im,(x,195,x+410,410),lambda r,g,b:b>r+55)
                    # Normalize horizontal plot extents before comparing the two curves.
                    lo, _, hi, _ = ink.getbbox()
                    trace = []
                    for step in range(1,100):
                        col = lo + int((hi-lo)*step/100)
                        bounds = ink.crop((col,0,col+1,ink.height)).getbbox()
                        assert bounds, (key,step)
                        trace.append((bounds[1]+bounds[3])/2)
                    traces.append(trace)
                error = sum(abs(a-b) for a,b in zip(*traces))/len(traces[0])
                assert error < 6, (key,error)
                local[key] = dict(mean_y_px=round(error,2))

    for i in range(1, slide_count + 1):
        with Image.open(proof / f'office-{i}.png') as a, Image.open(proof / f'preview-{i}.png') as b:
            assert a.size == b.size, (a.size, b.size)
            delta = ImageChops.difference(a.convert('RGB'), b.convert('RGB'))
            delta.save(proof / f'diff-{i}.png')
            error = sum(ImageStat.Stat(delta).mean) / (3 * 255)
            report.append(round(error, 5))
            compare_charts(i, (a,b))
            for name, rect in regions.get(i, []):
                samples = [img.crop(rect).convert('L') for img in (a,b)]
                masks = [img.point(lambda p: 255 if p < 155 else 0) for img in samples]
                bounds = [mask.getbbox() for mask in masks]
                assert all(bounds), (name, bounds)
                shift = max(abs(x-y) for x,y in zip(*bounds))
                # Integrate fractional coverage against each region's background.
                # Counting thresholded pixels loses lightly antialiased strokes.
                ink = [sum(max(0, img.getpixel((0, 0)) - shade) * count
                           for shade, count in enumerate(img.histogram())) for img in samples]
                area = ink[1] / ink[0]
                overlap = ImageChops.darker(*masks).histogram()[255] / ImageChops.lighter(*masks).histogram()[255]
                local[name] = dict(edge_px=shift, ink_ratio=round(area,3), iou=round(overlap,3))
    (proof / 'regions.json').write_text(json.dumps(local, indent=2))
    print('Mean absolute RGB difference per slide', report)
    (proof / 'metrics.json').write_text(json.dumps(report))
    def embedded(kind, i):
        data = (proof / f'{kind}-{i}.png').read_bytes()
        return 'data:image/png;base64,' + base64.b64encode(data).decode('ascii')

    sections = ''.join(f'<h2>第 {i} 页 · 平均 RGB 绝对差 {report[i-1]:.2%}</h2><section>' + ''.join(
        f'<figure><figcaption>{title}</figcaption><img alt="{title} {i}" src="{embedded(kind, i)}"></figure>'
        for title, kind in [('PowerPoint', 'office'), ('Camellia', 'preview'), ('绝对差值', 'diff')])
        + '</section>' for i in range(1, slide_count + 1))
    (proof / 'index.html').write_text("""<!doctype html><meta charset="utf-8"><title>PPTX 渲染对照</title>
    <style>body{background:#eee;font:16px system-ui;margin:2%}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:12px}figure{margin:0}img{width:100%}</style>
    <h1>PowerPoint 与 Camellia 渲染对照</h1>差值图中，黑色表示像素一致，越亮表示差异越大。""" + sections, encoding='utf-8')
    # Allow for machine-specific font rasterization above the observed 0.7-1.9% range.
    assert max(report) < .04, report
    for name, metrics in local.items():
        if 'iou' not in metrics:
            continue
        if name in ('hexagon', 'trapezoid', 'arrow', 'curve'):
            assert metrics['iou'] > (.55 if name == 'curve' else .95), (name, metrics)
        else:
            assert metrics['edge_px'] <= 8 and .55 < metrics['ink_ratio'] < 1.55, (name, metrics)
