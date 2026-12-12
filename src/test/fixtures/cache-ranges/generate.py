"""Regenerate with XlsxWriter 3.3.5. Supply numeric caches for non-calculating readers."""
from pathlib import Path
import xlsxwriter

here = Path(__file__).parent
with xlsxwriter.Workbook(here / "ranges.xlsx") as book:
    data, other, calc = [book.add_worksheet(n) for n in ("Data", "L'été ΟΣ", "Calc")]
    data.write_column("A1", range(1, 11))
    data.write_column("B1", range(1, 11))
    other.write_column("A1", range(1, 6))
    for i, (formula, value) in enumerate([
        ("SUM(A2 : A4)", 9),
        ("SUM(Data!A2:data!A4)", 9),
        ("SUM(A2:A4)", 9),
        ("SUM(A2:INDEX(B2:B4,3))", 18),
        ("SUM(INDEX(A2:A4,1):B4)", 18),
        ("SUM((A2):B4)", 18),
        ('SUMIF(A1:A10,">0",B1)', 55),
        ('IF(1,AVERAGEIF(A1:A10,">0",B1),0)', 5.5),
        ('COUNTIFS(A1:A10,">0",B1:B10,">0")', 10),
        ('LEN("A2 : A4")', 7),
        ("SUM([1]Data!A2 : A4)", 23),
        ("SUM($A4\t:\nA$2)", 9),
    ]):
        data.write_formula(i, 3, '=' + formula, None, value)
    for i, (formula, value) in enumerate([
        ("SUM(Data!$A4 : A$2)", 9),
        ("SUM(Data!A4:DATA!$A$2)", 9),
        ("Data!D1+1", 10),
        ("Data!D2+1", 10),
        ("Data!D4+1", 19),
        ("Data!D7+1", 56),
        ("Data!D8+1", 6.5),
        ("SUM('L''été ΟΣ'!A4:'L''été οσ'!A2)", 9),
        ("SUM('Data:L''été ΟΣ'!A2:A4)", 18),
        ("SUM(Data!2 : 4)", 54),
        ("SUM(Data!A:Data!B)", 110),
    ]):
        calc.write_formula(i, 0, '=' + formula, None, value)

# 500 formulas with 200 distinct ranges each fill the ordinary range budget.
with xlsxwriter.Workbook(here / "full.xlsx") as book:
    data = book.add_worksheet("Data")
    data.write_column("A1", [2, 3, 4])
    data.write_formula("B1", "=SUM(A1 : A3)", None, 9)
    data.write_formula("B2", "=B1+1", None, 10)
    calls = ','.join(f'C{i}:C{i+1}' for i in range(1, 201))
    for i in range(500):
        data.write_formula(i, 4, '=SUM(' + calls + ')', None, 0)

with xlsxwriter.Workbook(here / "oversized.xlsx") as book:
    data = book.add_worksheet("Data")
    data.write_column("A1", [1, 1, 1])
    data.write_column("B1", [10, 20, 30])
    data.write_column("C1", [4, 5, 6])
    total = 'SUMIF(A1:A3,1,B1:C3)'
    data.write_formula("D1", '=' + total, None, 60)
    data.write_formula("D2", '=AVERAGEIF(A1:A3,1,B1:C3)', None, 20)
    data.write_formula("D3", '=D1+D2', None, 80)
    data.write_formula("D4", '=' + total + '+SUM(B1:C3)', None, 135)
    data.write_formula("D5", '=SUM(B1:C3)+' + total, None, 135)
