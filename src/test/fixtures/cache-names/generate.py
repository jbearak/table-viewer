"""XlsxWriter 3.3.5. Every cached value below supplied by the test."""
from pathlib import Path
import xlsxwriter
from xlsxwriter.utility import xl_col_to_name

def book(name):
    return xlsxwriter.Workbook(Path(__file__).with_name(name + '.xlsx'))

with book('basic') as w:
    d = w.add_worksheet('Data')
    c = w.add_worksheet('Calc')
    w.define_name('Units', '=Data!$A$3')
    w.define_name('AliasUnits', '=Units')
    w.define_name('Rate', '=Data!$A$2')
    w.define_name('Calc!Rate', '=Data!$A$3')
    w.define_name('Relative', '=Data!A1')
    w.define_name('CycleLeft', '=CycleRight+Data!$A$3')
    w.define_name('CycleRight', '=CycleLeft')
    d.write_column('A1', ['Units', 2, 5, 8])
    d.write_formula('B1', '=SUM(A2 : A4)', None, 15)
    d.write_formula('B2', '=SUM(Data!A2:Data!A4)', None, 15)
    d.write_formula('B3', '=SUM(A2:A4)', None, 15)
    d.write_formula('B4', '=Calc!Rate', None, 5)
    d.write_formula('B5', '=Rate', None, 2)
    c.write_formula('A3', '=Relative', None, 5)
    c.write_formula('A4', '=Relative', None, 8)
    c.write_formula('B1', '=Units*2', None, 10)
    c.write_formula('B2', '=AliasUnits+1', None, 6)
    c.write_formula('B3', '=B2+1', None, 7)
    c.write_formula('B4', '=Rate', None, 5)
    c.write_formula('B5', '=CycleRight', None, 0)

with book('names') as w:
    d = w.add_worksheet('Data')
    d.write_number('A1', 5)
    for i in range(1, 1501):
        w.define_name(f'Alias_{i}', '=Data!$A$1' if i == 1 else f'=Alias_{i-1}')
        d.write_formula(i-1, 1, f'=Alias_{i}', None, 5)

with book("conditional-names") as w:
    sheet = w.add_worksheet("Data")
    sheet.write_column("A1", [1, 2, 3])
    sheet.write_column("B1", [10, 20, 30])
    sheet.write("D1", 1)
    sheet.write("C2", 2)
    w.define_name("Threshold", "=Data!$D$1")
    w.define_name("Quantities", "=Data!$A$1:$A$3")
    sheet.write_formula("F1", '=SUMIF(A1:A3,">"&Threshold,B1)', None, 50)
    sheet.write_formula("G1", '=AVERAGEIF(A1:A3,">"&Threshold,B1)', None, 25)
    sheet.write_formula("H1", '=COUNTIFS(Quantities,">1",B1:B3,">0")', None, 2)
    sheet.write_formula("I1", "=F1+G1+H1", None, 77)
    sheet.write_formula("J1", '=SUMIF(A1:A3,">0",B1:C3)', None, 60)
    sheet.write_formula("K1", '=AVERAGEIF(A1:A3,">0",B1:C3)', None, 20)

with book('plans') as w:
    d = w.add_worksheet('Data')
    w.add_worksheet('Empty')
    w.define_name('Units', '=$A$1')
    d.write('A1', 5)
    d.write_formula('B1', '=Units', None, 5)
    d.write_formula('C1', '=B1+A1', None, 10)
    d.write_formula('D1', '=1+1', None, 2)

with book('scopes') as w:
    data = w.add_worksheet('Data')
    chart_sheet = w.add_chartsheet('Chart')
    calc = w.add_worksheet('Calc')
    other = w.add_worksheet("L'été ΟΣ")
    data.write_column('A1', [1, 2, 3])
    chart = w.add_chart({'type': 'line'})
    chart.add_series({'values': '=Data!$A$1:$A$3'})
    chart_sheet.set_chart(chart)
    w.define_name('Rate', '=Data!$A$1')
    w.define_name('Calc!Rate', '=Data!$A$2')
    w.define_name("L'été ΟΣ!Rate", '=Data!$A$3')
    w.define_name('AliasRate', '=Rate')
    w.define_name('GlobalAmount', '=Data!$A$3')
    w.define_name('Own', '=!$A1')
    for sheet in (calc, other):
        sheet.write('A1', 7)
        sheet.write_formula('B1', '=Rate', None, 2 if sheet == calc else 3)
        sheet.write_formula('B2', '=AliasRate', None, 2 if sheet == calc else 3)
        sheet.write_formula('B3', '=Own', None, 7)
    calc.write_formula('C1', '=[0]!Rate', None, 1)
    calc.write_formula('C2', '=[1]!Rate', None, 11)
    calc.write_formula('C3', '=Data!GlobalAmount', None, 3)
    calc.write_formula('C4', "='L''été οσ'!Rate", None, 3)

with book('opaque') as w:
    data = w.add_worksheet('Data')
    data.add_table('A1:A3', {'name': 'Table1', 'columns': [{'header': 'Sales'}], 'data': [[5], [8]]})
    data.write('B1', 2)
    w.define_name('Sales', '=Table1[Sales]')
    w.define_name('AnyDay', '=TODAY()')
    w.define_name('NextDay', '=AnyDay+1')
    w.define_name('Scale', '=_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)')
    w.define_name('UnknownAlias', '=Nonexistent')
    w.define_name('Constant', '=42')
    for i, (formula, value) in enumerate([
        ('SUM(Sales)', 13), ('NextDay', 46001), ('Scale(3)', 6), ('UnknownAlias', 12),
        ('Constant', 42), ('LEN("Sales")', 5), ('C1+1', 14), ('MissingName', 32),
    ]):
        data.write_formula(i, 2, '=' + formula, None, value)

# 100,000 charged rectangles plus one optional rectangle through a name.
with book('full') as w:
    data = w.add_worksheet('Data')
    w.define_name('ValuesRange', '=Data!$A$1:$A$3')
    data.write_column('A1', [2, 3, 4])
    data.write_formula('B1', '=SUM(ValuesRange)', None, 9)
    data.write_formula('B2', '=B1+1', None, 10)
    areas = ','.join(f'C{i}:C{i+1}' for i in range(1, 201))
    for i in range(500):
        data.write_formula(i, 4, '=SUM(' + areas + ')', None, 0)

for depth in (8, 65):
    with book('chain' + str(depth)) as w:
        data = w.add_worksheet('Data')
        calc = w.add_worksheet('Calc')
        data.write_number('A1', 10)
        w.define_name('NamedTotal', '=Data!$A$1+SUM(Data!$B$1:$B$2)')
        calc.write_formula('A1', '=NamedTotal', None, 10)
        for i in range(depth):
            formula = '{=' + xl_col_to_name(2*i) + '1*{1,1}}'
            calc.write_array_formula(0, 2*i+1, 0, 2*i+2, formula, None, 10)
            calc.write_number(0, 2*i+2, 10)
        calc.write_formula('A2', '=' + xl_col_to_name(2*depth) + '1+1', None, 11)
        calc.write_formula('B2', '=1+1', None, 2)
