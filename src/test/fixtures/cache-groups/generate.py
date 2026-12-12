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
