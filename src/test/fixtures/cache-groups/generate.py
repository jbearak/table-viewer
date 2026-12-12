"""XlsxWriter 3.3.5, with explicit cached values for the reader tests."""
from pathlib import Path
import xlsxwriter


def book(name):
    return xlsxwriter.Workbook(Path(__file__).with_name(name + '.xlsx'))


with book('fixed') as w:
    s = w.add_worksheet('Data')
    s.write('A1', 5)
    s.write_array_formula('D1:E1', '{=A1*{1,2}}', None, 5)
    s.write('E1', 10)
    w.define_name('Units', '=Data!$E$1')
    s.write_formula('B1', '=Units', None, 10)
    s.write_formula('C1', '=B1+A1', None, 15)
    s.write_formula('F1', '=A1+1', None, 6)
    s.write_formula('G1', '=1+1', None, 2)
    s.write_formula('H1', '=E1', None, 10)
    other = w.add_worksheet('Other')
    other.write_formula('A1', '=SUM(Data!E1:E3)', None, 10)
    other.write_formula('B1', '=A1+1', None, 11)

with book('layout') as w:
    s = w.add_worksheet('Data')
    s.write_column('A1', [1, 5, 2])
    w.define_name('Units', '=Data!$A$2')
    c = w.add_worksheet('Calc')
    c.write_array_formula('A1:B1', '{=Units*{1,2}}', None, 5)
    c.write('B1', 10)
    c.write_formula('C1', '=B1+1', None, 11)

for kind in ['typed', 'grow', 'blocked', 'single']:
    with book(kind) as w:
        s = w.add_worksheet('Data')
        s.write('A1', 1)
        if kind == 'grow':
            s.write_dynamic_array_formula('D1:D2', '=SEQUENCE(A1)', None, 1)
            s.write('D2', 2)
        if kind == 'blocked':
            s.write_dynamic_array_formula('D1', '=SEQUENCE(4)', None, '#SPILL!')
            s.write('D2', 99)
        if kind == 'single':
            s.write_dynamic_array_formula('D1', '=A1', None, 1)
        s.write_formula('E1', '=D2+1' if kind == 'single' else '=D4+1', None, 1)
        s.write_formula('F1', '=E1+A1', None, 2)
        s.write_formula('B1', '=A1+1', None, 2)
        s.write_formula('J1', '=A1+1', None, 2)
        s.write('J6', 123)

with book('table') as w:
    c = w.add_worksheet('Calc')
    s = w.add_worksheet('Data')
    s.write_row('A1', ['Amount', 'Extra', 'Output'])
    s.add_table('B3:C6', {'name': 'Sales', 'columns': [{'header': 'Amount'}, {'header': 'Total'}],
                          'data': [[1, 0], [5, 0], [3, 0]]})
    s.write('A5', 90)
    s.write_formula('C4', '=Sales[[#This Row],[Amount]]*2', None, 2)
    s.write_formula('C5', '=[@Amount]*2', None, 10)
    s.write_formula('C6', '=SUM([Amount])', None, 9)
    s.write_formula('D5', '=C5+1', None, 11)
    c.write('A1', 3)
    c.write_formula('B1', '=SUM(Sales[Amount])', None, 9)
    c.write_formula('C1', '=B1+1', None, 10)
    c.write_formula('D1', '=SUM(Sales[[#Data],[Amount]])', None, 9)
    c.write_formula('E1', '=SUM(Sales)', None, 30)
    c.write_formula('F1', '=1+1', None, 2)

with book('header-spill') as w:
    s = w.add_worksheet('Data')
    s.write_row('A1', ['Qty', 'Total'])
    s.write_dynamic_array_formula('A2', '=SEQUENCE(2)', None, '#SPILL!')
    s.write('A3', 99)
    s.write_formula('B3', '=[@Qty]+1', None, 100)

with book('lookup') as w:
    s = w.add_worksheet('Data')
    s.write_row('A1', [1, 10, 20])
    s.write_row('A2', [2, 30, 40])
    s.write_formula('G1', '=F1+A1', None, 1)

with book('stable') as w:
    s = w.add_worksheet('Data')
    s.write_dynamic_array_formula('D1:D2', '=SEQUENCE(2)', None, 1)
    s.write('D2', 2)
    s.write_formula('F1', '=G1+H1', None, 10)
    s.write_row('G1', [3, 7])
    s.write_formula('I1', '=MAX(9,5)', None, 9)
    s.write_formula('J1', '=I1+G1', None, 12)
    s.write_formula('K1', '=D2+G1', None, 5)
    t = w.add_worksheet('Other')
    t.add_table('B3:C6', {'name': 'Sales', 'columns': [{'header': 'Amount'}, {'header': 'Total'}],
                          'data': [[1, 0], [5, 0], [3, 0]]})

with book('selectors') as w:
    c = w.add_worksheet('Calc')
    s = w.add_worksheet('Data')
    s.add_table('A1:B3', {'name': 'Sales', 'columns': [{'header': '#Data'}, {'header': 'Amount'}],
                          'data': [[1, 10], [2, 20]]})
    c.write_formula('A1', '=SUM(Sales[#Data])', None, 33)
    c.write_formula('B1', "=SUM(Sales['#Data])", None, 3)
    c.write_formula('C1', '=SUM(Sales[#All])', None, 33)

with book('selector-collision') as w:
    c = w.add_worksheet('Calc')
    s = w.add_worksheet('Data')
    s.add_table('A1:C3', {'name': 'Sales', 'columns': [{'header': 'Qty'}, {'header': 'Price'},
                                                       {'header': 'Qty]:[Price'}],
                          'data': [[1, 10, 90], [2, 20, 99]]})
    c.write_formula('A1', '=SUM(Sales[[Qty]:[Price]])', None, 33)
    c.write_formula('B1', "=SUM(Sales[Qty']:'[Price])", None, 189)

with book('sumproduct') as w:
    s = w.add_worksheet('Data')
    s.write_column('A1', [2, 3, 0])
    s.write_formula('B1', '=SUMPRODUCT(A1:A2,A1:A2)', None, 13)
    s.write('C1', 6)
    s.write_formula('D1', '=C1+1', None, 7)

with book('spill-result-string') as w:
    s = w.add_worksheet('Data')
    s.write_column('A1', [1, 0])
    s.write_dynamic_array_formula('B1:B2', '=IF(A1:A2>0,"#SPILL!",2)', None, '#SPILL!')
    s.write('B2', 2)

with book('transpose') as w:
    s = w.add_worksheet('Data')
    s.write_array_formula('C1:E1', '=TRANSPOSE(A2 : A4)', None, 2)
    s.write('D1', 3)
    s.write('E1', 4)
    s.write_column('A2', [2, 3, 4])

with book('indirect-layout') as w:
    data = w.add_worksheet('Data')
    data.write_column('A1', [5, 6])
    calc = w.add_worksheet('Calc')
    calc.write_formula('A1', '=INDIRECT("Data!A1")', None, 5)
    calc.write_array_formula('B1:C1', '=COLUMN(B1:C1)', None, 2)
    calc.write('C1', 3)

with book('moved-total') as w:
    s = w.add_worksheet('Data')
    s.write_column('A1', [5, 6])
    s.write_formula('A3', '=SUM(A1:A2)', None, 11)
    s.write_formula('B3', '=ROW()', None, 3)

with book('sequence') as w:
    s = w.add_worksheet('Data')
    s.write('A1', 3)
    s.write_dynamic_array_formula('D1:D3', '=SEQUENCE(A1)', None, 1)
    s.write_column('D2', [2, 3])
    s.write('D4', 99)

with book('shadowed-cut') as w:
    data = w.add_worksheet('Data')
    calc = w.add_worksheet('Calc')
    data.write('A1', 5)
    calc.write('A1', 9)
    w.define_name('Quantity', '=Data!$A$1')
    w.define_name('Calc!Quantity', '=Calc!$A$1')
    calc.write_array_formula('C1:D1', '{=Quantity*{1,2}}', None, 9)
    calc.write('D1', 18)

with book('header-reset') as w:
    data = w.add_worksheet('Data')
    calc = w.add_worksheet('Calc')
    data.write_row('A1', ['Quantity', 'Price'])
    data.write_row('A2', [1, 2])
    calc.write_array_formula('C1:D1', '{={1,2}}', None, 1)
    calc.write('D1', 2)

with book('preview-matrix') as w:
    data = w.add_worksheet('Data')
    data.write_column('A1', [1, 2, 3, 4, 5, 6])
    data.write_column('B1', [7, 8, 9, 10, 11, 12])
    data.write_formula('F1', '=SUM(A1:A6)', None, 21)
    data.write_formula('F2', '=B1*2', None, 14)
    data.write_formula('F3', '=F1+F2', None, 35)
    w.define_name('Units', '=Data!$B$1:$B$3')
    calc = w.add_worksheet('Calc')
    calc.write_formula('A1', '=SUM(Data!A1:A6)', None, 21)
    calc.write_formula('B1', '=INDIRECT("Data!A1")', None, 1)
    calc.write_formula('C1', '=SUM(Units)', None, 24)
    calc.write_array_formula('D1:E1', '{=TRANSPOSE(Data!B1:B2)}', None, 7)
    calc.write('E1', 8)
    other = w.add_worksheet('Other')
    other.write_array_formula('A1:B1', '{={1,2}}', None, 1)
    other.write('B1', 2)

    outputs = w.add_worksheet('Outputs')
    outputs.write_array_formula('C1:E1', '{=TRANSPOSE(Data!A1:A3)}', None, 1)
    outputs.write_row('D1', [2, 3])
    outputs.write_array_formula('H1:H3', '{=Data!A1:A3*2}', None, 2)
    outputs.write_column('H2', [4, 6])
